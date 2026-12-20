import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import * as cloudtrail from 'aws-cdk-lib/aws-cloudtrail';
import type * as events from 'aws-cdk-lib/aws-events';
import type * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

/** `detail-type` de las llamadas a un servicio de AWS que CloudTrail lleva a EventBridge. */
export const API_CALL_DETAIL_TYPE = 'AWS API Call via CloudTrail';

export interface ApiCallPatternOptions {
  /** El servicio de AWS como en su `eventSource`, sin `.amazonaws.com`: `cognito-idp`, `s3`, `kms`… */
  readonly service: string;
  /** Las llamadas (`eventName`), por ejemplo `ChangePassword` o `VerifyUserAttribute`. */
  readonly eventNames: readonly string[];
  /** Más filtros sobre `detail` (por ejemplo, sobre `requestParameters` o `errorCode`). */
  readonly detail?: Readonly<Record<string, unknown>>;
}

/**
 * El patrón de EventBridge de unas llamadas a un servicio de AWS que apunta CloudTrail, para la regla
 * que las lleva a la cola de un servicio ({@link QueueConsumer.addEventRule}). Llegan al bus `default`
 * de la cuenta y la región de la llamada si la cuenta tiene un registro ({@link AccountTrail} o el de la
 * organización).
 *
 * ```ts
 * cuentas.addEventRule('CognitoChanges', {
 *   eventPattern: apiCallEventPattern({ service: 'cognito-idp', eventNames: ['ChangePassword', 'SetUserMFAPreference'] }),
 * });
 * ```
 */
export function apiCallEventPattern(options: ApiCallPatternOptions): events.EventPattern {
  if (!/^[a-z0-9-]+$/.test(options.service)) throw new Error(`El servicio va como en su eventSource, sin ".amazonaws.com" (por ejemplo, "cognito-idp"): "${options.service}".`);
  if (options.eventNames.length === 0) throw new Error(`Indica al menos una llamada (eventName) de ${options.service}.`);
  return {
    source: [`aws.${options.service}`],
    detailType: [API_CALL_DETAIL_TYPE],
    detail: { ...options.detail, eventSource: [`${options.service}.amazonaws.com`], eventName: [...options.eventNames] },
  };
}

export interface AccountTrailProps {
  readonly trailName?: string;
  /** Días que se guardan los registros en el bucket. Por defecto, 365. */
  readonly retentionDays?: number;
  /** Clave KMS para cifrar los registros. Por defecto, el cifrado de S3 (SSE-S3). */
  readonly encryptionKey?: kms.IKey;
  /** También las llamadas de solo lectura. Por defecto, solo las de escritura, que son las que llegan a EventBridge sin más. */
  readonly readEvents?: boolean;
  /** Por defecto, el bucket se conserva. */
  readonly removalPolicy?: RemovalPolicy;
}

/**
 * Un registro (trail) de CloudTrail de la cuenta, para que las llamadas a los servicios de AWS lleguen
 * a EventBridge como «AWS API Call via CloudTrail»: eventos de administración de escritura,
 * multirregión, con los servicios globales y la validación de los ficheros, en un bucket privado,
 * cifrado y que borra los registros pasado un tiempo.
 *
 * Solo hace falta si la cuenta no tiene ya un registro (por ejemplo, el de la organización): con uno,
 * los eventos ya llegan, y dos registros de lo mismo cuestan el doble. Va en el stack con estado.
 *
 * ```ts
 * new AccountTrail(core, 'Trail');
 * ```
 */
export class AccountTrail extends Construct {
  readonly trail: cloudtrail.Trail;
  readonly bucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: AccountTrailProps = {}) {
    super(scope, id);
    const retentionDays = props.retentionDays ?? 365;
    if (!Number.isInteger(retentionDays) || retentionDays < 1) throw new Error(`${this.node.path}: \`retentionDays\` tiene que ser un entero desde 1, no ${retentionDays}.`);

    this.bucket = new s3.Bucket(this, 'Bucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      minimumTLSVersion: 1.2,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [{ id: `expire-${retentionDays}d`, expiration: Duration.days(retentionDays), abortIncompleteMultipartUploadAfter: Duration.days(1) }],
      removalPolicy: props.removalPolicy ?? RemovalPolicy.RETAIN,
    });
    this.trail = new cloudtrail.Trail(this, 'Trail', {
      trailName: props.trailName,
      bucket: this.bucket,
      encryptionKey: props.encryptionKey,
      isMultiRegionTrail: true,
      includeGlobalServiceEvents: true,
      enableFileValidation: true,
      managementEvents: props.readEvents === true ? cloudtrail.ReadWriteType.ALL : cloudtrail.ReadWriteType.WRITE_ONLY,
      sendToCloudWatchLogs: false,
    });
  }

  get trailArn(): string {
    return this.trail.trailArn;
  }
}
