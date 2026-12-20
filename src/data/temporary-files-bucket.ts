import { Duration, Names, RemovalPolicy } from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { QueueConsumer } from '../messaging/queue-consumer.js';

/** Los ficheros de un prefijo se borran a los `days` días de crearse. */
export interface FileExpiration {
  /** Por ejemplo, `exports/`. Vacío: todo el bucket. */
  readonly prefix: string;
  /** Días enteros, desde 1. */
  readonly days: number;
}

export interface TemporaryFilesBucketProps {
  readonly bucketName?: string;
  /** Al menos una regla, por ejemplo `[{ prefix: 'exports/', days: 8 }]`. */
  readonly expirations: readonly FileExpiration[];
  /** Clave KMS propia. Por defecto, cifrado gestionado por S3 (SSE-S3). */
  readonly encryptionKey?: kms.IKey;
  /** Por defecto, se conserva. Para borrarlo, el bucket tiene que estar vacío. */
  readonly removalPolicy?: RemovalPolicy;
}

export interface ObjectCreatedOptions {
  /** Solo los ficheros cuya clave empieza así (por ejemplo, `exports/`). */
  readonly prefix?: string;
  /** Solo los ficheros cuya clave acaba así (por ejemplo, `.json`). */
  readonly suffix?: string;
  /** Cola para los avisos que EventBridge no consigue entregar a la cola. */
  readonly deadLetterQueue?: sqs.IQueue;
}

/**
 * Bucket donde varios servicios dejan ficheros que otro recoge y que se borran solos pasado un tiempo
 * (por ejemplo, las exportaciones de datos: `exports/{exportId}/{servicio}.json`). Va en el stack con
 * estado: privado, cifrado, sin acceso público, solo TLS y sin versiones (lo que caduca se borra de
 * verdad).
 *
 * Los avisos de ficheros creados van por EventBridge: el bucket solo envía sus eventos al bus
 * `default`, y {@link notifyObjectCreated} crea la regla de cada servicio en el stack de su cola. Así
 * el bucket no apunta a ninguna cola (no hay referencias circulares entre stacks) y varios servicios
 * pueden escuchar prefijos que se solapan, algo que las notificaciones de S3 no admiten.
 */
export class TemporaryFilesBucket extends Construct {
  readonly bucket: s3.Bucket;
  readonly expirations: readonly FileExpiration[];
  private readonly encryptionKey: kms.IKey | undefined;

  constructor(scope: Construct, id: string, props: TemporaryFilesBucketProps) {
    super(scope, id);
    this.expirations = validExpirations(this.node.path, props.expirations);
    this.encryptionKey = props.encryptionKey;

    this.bucket = new s3.Bucket(this, 'Bucket', {
      bucketName: props.bucketName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: props.encryptionKey === undefined ? s3.BucketEncryption.S3_MANAGED : s3.BucketEncryption.KMS,
      encryptionKey: props.encryptionKey,
      bucketKeyEnabled: props.encryptionKey === undefined ? undefined : true,
      enforceSSL: true,
      minimumTLSVersion: 1.2,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      versioned: false,
      lifecycleRules: [
        ...this.expirations.map(({ prefix, days }) => ({
          id: `expire-${prefix === '' ? 'all' : prefix.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '')}-${days}d`,
          prefix: prefix === '' ? undefined : prefix,
          expiration: Duration.days(days),
        })),
        { id: 'abort-incomplete-uploads', abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
      removalPolicy: props.removalPolicy ?? RemovalPolicy.RETAIN,
    });
    // Directamente en CloudFormation: `eventBridgeEnabled` de la L2 crea una Lambda de recurso propio
    // para algo que CloudFormation ya sabe hacer.
    (this.bucket.node.defaultChild as s3.CfnBucket).notificationConfiguration = { eventBridgeConfiguration: { eventBridgeEnabled: true } };
  }

  get bucketName(): string {
    return this.bucket.bucketName;
  }

  get bucketArn(): string {
    return this.bucket.bucketArn;
  }

  /**
   * Permiso para dejar ficheros (`s3:PutObject` y abortar subidas por partes). `keys` es un prefijo
   * (`exports/`) o, si lleva `*`, un patrón de claves: con `exports/*\/permisos.json` cada servicio
   * solo puede escribir su propio fichero.
   */
  grantWrite(grantee: iam.IGrantable, keys: string): void {
    const { objects } = this.keyPattern(keys);
    grantee.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({ actions: ['s3:PutObject', 's3:AbortMultipartUpload'], resources: [this.bucket.arnForObjects(objects)] }),
    );
    this.encryptionKey?.grant(grantee, 'kms:GenerateDataKey', 'kms:Decrypt');
  }

  /**
   * Permiso para leer (`s3:GetObject`). Es lo que necesita el rol que firma los enlaces de descarga:
   * un enlace firmado vale lo que valen los permisos de quien lo firma, y caduca cuando caducan sus
   * credenciales aunque se pida más tiempo (en una Lambda, unas horas).
   */
  grantRead(grantee: iam.IGrantable, keys: string): void {
    const { objects } = this.keyPattern(keys);
    grantee.grantPrincipal.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: [this.bucket.arnForObjects(objects)] }));
    this.encryptionKey?.grantDecrypt(grantee);
  }

  /** Permiso para borrar (`s3:DeleteObject`) y para listar el prefijo (`s3:ListBucket`), para saber qué borrar. */
  grantDelete(grantee: iam.IGrantable, keys: string): void {
    const { objects, listPrefix } = this.keyPattern(keys);
    grantee.grantPrincipal.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['s3:DeleteObject'], resources: [this.bucket.arnForObjects(objects)] }));
    grantee.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListBucket'],
        resources: [this.bucket.bucketArn],
        // Sin prefijo fijo (un patrón que empieza por `*`), todo el bucket: un listado sin prefijo no
        // tiene `s3:prefix` y la condición lo rechazaría.
        conditions: listPrefix === '' ? undefined : { StringLike: { 's3:prefix': [`${listPrefix}*`] } },
      }),
    );
  }

  /**
   * Avisa a una cola de cada fichero creado, filtrado por prefijo y sufijo. La regla se crea en el
   * stack de la cola, en el bus `default` (S3 no publica en otro). El mensaje es el evento
   * `Object Created` de EventBridge: la clave, sin codificar, está en `detail.object.key`.
   */
  notifyObjectCreated(queue: sqs.IQueue | QueueConsumer, options: ObjectCreatedOptions = {}): events.Rule {
    const { prefix, suffix } = options;
    for (const [name, value] of [['prefix', prefix], ['suffix', suffix]] as const) {
      if (value !== undefined && value.length === 0) throw new Error(`${this.node.path}: \`${name}\` no puede estar vacío; quítalo.`);
    }
    const scope: Construct = queue;
    const base = `ObjectCreated${Names.uniqueId(this)}`;
    let id = base;
    for (let index = 2; scope.node.tryFindChild(id) !== undefined; index++) id = `${base}${index}`;

    const key = keyFilter(prefix, suffix);
    return new events.Rule(scope, id, {
      description: `Ficheros creados en ${this.node.path}${prefix === undefined ? '' : ` ${prefix}`}${suffix === undefined ? '' : ` *${suffix}`}`,
      eventPattern: {
        source: ['aws.s3'],
        detailType: ['Object Created'],
        detail: { bucket: { name: [this.bucket.bucketName] }, ...(key === undefined ? {} : { object: { key } }) },
      },
      targets: [new targets.SqsQueue(queue instanceof QueueConsumer ? queue.queue : queue, { deadLetterQueue: options.deadLetterQueue })],
    });
  }

  private keyPattern(keys: string): { objects: string; listPrefix: string } {
    if (keys.length === 0) throw new Error(`${this.node.path}: indica un prefijo (por ejemplo, "exports/") o un patrón de claves.`);
    if (keys.startsWith('/')) throw new Error(`${this.node.path}: las claves de S3 no empiezan por "/": "${keys}".`);
    if (!keys.includes('*')) return { objects: `${keys}*`, listPrefix: keys };
    return { objects: keys, listPrefix: keys.slice(0, keys.indexOf('*')) };
  }
}

function validExpirations(path: string, expirations: readonly FileExpiration[]): readonly FileExpiration[] {
  if (expirations.length === 0) throw new Error(`${path}: indica al menos una regla en \`expirations\` (por ejemplo, { prefix: 'exports/', days: 8 }).`);
  const seen = new Set<string>();
  for (const { prefix, days } of expirations) {
    if (prefix.startsWith('/')) throw new Error(`${path}: las claves de S3 no empiezan por "/": "${prefix}".`);
    if (prefix.includes('*')) throw new Error(`${path}: el prefijo de una regla no admite "*": "${prefix}".`);
    if (!Number.isInteger(days) || days < 1) throw new Error(`${path}: los días de "${prefix}" tienen que ser un entero desde 1, no ${days}.`);
    if (seen.has(prefix)) throw new Error(`${path}: hay dos reglas para el prefijo "${prefix}".`);
    seen.add(prefix);
  }
  return [...expirations];
}

/** Filtro de EventBridge para la clave: prefijo, sufijo o los dos (con un comodín en medio). */
export function keyFilter(prefix: string | undefined, suffix: string | undefined): string[] | undefined {
  if (prefix !== undefined && suffix !== undefined) {
    const literal = (text: string) => text.replace(/[\\*]/g, '\\$&');
    return events.Match.wildcard(`${literal(prefix)}*${literal(suffix)}`);
  }
  if (prefix !== undefined) return events.Match.prefix(prefix);
  if (suffix !== undefined) return events.Match.suffix(suffix);
  return undefined;
}
