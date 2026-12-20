import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import * as cloudtrail from 'aws-cdk-lib/aws-cloudtrail';
import type * as events from 'aws-cdk-lib/aws-events';
import type * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct, type IConstruct } from 'constructs';
import { catalog, type Language } from '../i18n/language.js';

const messages = catalog({
  en: {
    service: (service: string) => `The service goes as in its eventSource, without ".amazonaws.com" (for example, "cognito-idp"): "${service}".`,
    noEventNames: (service: string) => `Give at least one call (eventName) of ${service}.`,
    retentionDays: (path: string, days: number) => `${path}: \`retentionDays\` must be an integer from 1, not ${days}.`,
  },
  es: {
    service: (service: string) => `El servicio va como en su eventSource, sin ".amazonaws.com" (por ejemplo, "cognito-idp"): "${service}".`,
    noEventNames: (service: string) => `Indica al menos una llamada (eventName) de ${service}.`,
    retentionDays: (path: string, days: number) => `${path}: \`retentionDays\` tiene que ser un entero desde 1, no ${days}.`,
  },
});

/** The `detail-type` of the calls to an AWS service that CloudTrail brings to EventBridge. */
export const API_CALL_DETAIL_TYPE = 'AWS API Call via CloudTrail';

export interface ApiCallPatternOptions {
  /** The AWS service as in its `eventSource`, without `.amazonaws.com`: `cognito-idp`, `s3`, `kms`… */
  readonly service: string;
  /** The calls (`eventName`), for example `ChangePassword` or `VerifyUserAttribute`. */
  readonly eventNames: readonly string[];
  /** More filters on `detail` (for example, on `requestParameters` or `errorCode`). */
  readonly detail?: Readonly<Record<string, unknown>>;
}

/**
 * The EventBridge pattern of some calls to an AWS service that CloudTrail records, for the rule that
 * brings them to a service's queue ({@link QueueConsumer.addEventRule}). They reach the `default` bus
 * of the call's account and region if the account has a trail ({@link AccountTrail} or the
 * organization's). Errors are in the language of `scope`.
 *
 * ```ts
 * accounts.addEventRule('CognitoChanges', {
 *   eventPattern: apiCallEventPattern({ service: 'cognito-idp', eventNames: ['ChangePassword', 'SetUserMFAPreference'] }),
 * });
 * ```
 */
export function apiCallEventPattern(options: ApiCallPatternOptions, scope?: IConstruct | Language): events.EventPattern {
  if (!/^[a-z0-9-]+$/.test(options.service)) throw new Error(messages(scope).service(options.service));
  if (options.eventNames.length === 0) throw new Error(messages(scope).noEventNames(options.service));
  return {
    source: [`aws.${options.service}`],
    detailType: [API_CALL_DETAIL_TYPE],
    detail: { ...options.detail, eventSource: [`${options.service}.amazonaws.com`], eventName: [...options.eventNames] },
  };
}

export interface AccountTrailProps {
  readonly trailName?: string;
  /** Days the logs are kept in the bucket. Default: 365. */
  readonly retentionDays?: number;
  /** KMS key to encrypt the logs. Default: S3 encryption (SSE-S3). */
  readonly encryptionKey?: kms.IKey;
  /** Also read-only calls. Default: only write calls, which are the ones that reach EventBridge on their own. */
  readonly readEvents?: boolean;
  /** Default: the bucket is kept. */
  readonly removalPolicy?: RemovalPolicy;
}

/**
 * A CloudTrail trail for the account, so calls to AWS services reach EventBridge as "AWS API Call via
 * CloudTrail": write management events, multi-region, with global services and file validation, in a
 * private, encrypted bucket that deletes the logs after a while.
 *
 * Only needed if the account does not already have a trail (for example, the organization's): with
 * one, the events already arrive, and two trails of the same cost double. It goes in the stateful
 * stack.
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
    if (!Number.isInteger(retentionDays) || retentionDays < 1) throw new Error(messages(this).retentionDays(this.node.path, retentionDays));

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
