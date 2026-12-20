import { Duration, Names, RemovalPolicy } from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { catalog } from '../i18n/language.js';
import { QueueConsumer } from '../messaging/queue-consumer.js';

const messages = catalog({
  en: {
    emptyFilter: (path: string, name: string) => `${path}: \`${name}\` cannot be empty; remove it.`,
    noKeys: (path: string) => `${path}: give a prefix (for example, "exports/") or a key pattern.`,
    leadingSlash: (path: string, keys: string) => `${path}: S3 keys do not start with "/": "${keys}".`,
    noExpirations: (path: string) => `${path}: give at least one rule in \`expirations\` (for example, { prefix: 'exports/', days: 8 }).`,
    wildcardPrefix: (path: string, prefix: string) => `${path}: the prefix of a rule does not accept "*": "${prefix}".`,
    days: (path: string, prefix: string, days: number) => `${path}: the days of "${prefix}" must be an integer from 1, not ${days}.`,
    duplicate: (path: string, prefix: string) => `${path}: there are two rules for the prefix "${prefix}".`,
  },
  es: {
    emptyFilter: (path: string, name: string) => `${path}: \`${name}\` no puede estar vacío; quítalo.`,
    noKeys: (path: string) => `${path}: indica un prefijo (por ejemplo, "exports/") o un patrón de claves.`,
    leadingSlash: (path: string, keys: string) => `${path}: las claves de S3 no empiezan por "/": "${keys}".`,
    noExpirations: (path: string) => `${path}: indica al menos una regla en \`expirations\` (por ejemplo, { prefix: 'exports/', days: 8 }).`,
    wildcardPrefix: (path: string, prefix: string) => `${path}: el prefijo de una regla no admite "*": "${prefix}".`,
    days: (path: string, prefix: string, days: number) => `${path}: los días de "${prefix}" tienen que ser un entero desde 1, no ${days}.`,
    duplicate: (path: string, prefix: string) => `${path}: hay dos reglas para el prefijo "${prefix}".`,
  },
});

/** The files of a prefix are deleted `days` days after they are created. */
export interface FileExpiration {
  /** For example, `exports/`. Empty: the whole bucket. */
  readonly prefix: string;
  /** Whole days, from 1. */
  readonly days: number;
}

export interface TemporaryFilesBucketProps {
  readonly bucketName?: string;
  /** At least one rule, for example `[{ prefix: 'exports/', days: 8 }]`. */
  readonly expirations: readonly FileExpiration[];
  /** Customer KMS key. Default: S3-managed encryption (SSE-S3). */
  readonly encryptionKey?: kms.IKey;
  /** Default: kept. To delete it, the bucket must be empty. */
  readonly removalPolicy?: RemovalPolicy;
}

export interface ObjectCreatedOptions {
  /** Only the files whose key starts like this (for example, `exports/`). */
  readonly prefix?: string;
  /** Only the files whose key ends like this (for example, `.json`). */
  readonly suffix?: string;
  /** Queue for the notifications EventBridge fails to deliver to the queue. */
  readonly deadLetterQueue?: sqs.IQueue;
}

/**
 * A bucket where several services leave files that another one picks up, deleted automatically after a
 * while (for example, data exports: `exports/{exportId}/{service}.json`). It goes in the stateful stack:
 * private, encrypted, no public access, TLS only and no versions (what expires is really deleted).
 *
 * Notifications of created files go through EventBridge: the bucket only sends its events to the
 * `default` bus, and {@link notifyObjectCreated} creates each service's rule in its queue's stack. So
 * the bucket points to no queue (no circular references between stacks) and several services can
 * listen to overlapping prefixes, which S3 notifications do not support.
 */
export class TemporaryFilesBucket extends Construct {
  readonly bucket: s3.Bucket;
  readonly expirations: readonly FileExpiration[];
  private readonly encryptionKey: kms.IKey | undefined;

  constructor(scope: Construct, id: string, props: TemporaryFilesBucketProps) {
    super(scope, id);
    this.expirations = validExpirations(this, props.expirations);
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
    // Directly in CloudFormation: the L2's `eventBridgeEnabled` creates a custom resource Lambda for
    // something CloudFormation already does.
    (this.bucket.node.defaultChild as s3.CfnBucket).notificationConfiguration = { eventBridgeConfiguration: { eventBridgeEnabled: true } };
  }

  get bucketName(): string {
    return this.bucket.bucketName;
  }

  get bucketArn(): string {
    return this.bucket.bucketArn;
  }

  /**
   * Permission to leave files (`s3:PutObject` and aborting multipart uploads). `keys` is a prefix
   * (`exports/`) or, with `*`, a key pattern: with `exports/*\/entitlements.json` each service can
   * only write its own file.
   */
  grantWrite(grantee: iam.IGrantable, keys: string): void {
    const { objects } = this.keyPattern(keys);
    grantee.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({ actions: ['s3:PutObject', 's3:AbortMultipartUpload'], resources: [this.bucket.arnForObjects(objects)] }),
    );
    this.encryptionKey?.grant(grantee, 'kms:GenerateDataKey', 'kms:Decrypt');
  }

  /**
   * Permission to read (`s3:GetObject`). It is what the role that signs download links needs: a signed
   * link is worth the permissions of whoever signs it, and it expires when their credentials expire
   * even if more time is asked for (in a Lambda function, a few hours).
   */
  grantRead(grantee: iam.IGrantable, keys: string): void {
    const { objects } = this.keyPattern(keys);
    grantee.grantPrincipal.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: [this.bucket.arnForObjects(objects)] }));
    this.encryptionKey?.grantDecrypt(grantee);
  }

  /** Permission to delete (`s3:DeleteObject`) and to list the prefix (`s3:ListBucket`), to know what to delete. */
  grantDelete(grantee: iam.IGrantable, keys: string): void {
    const { objects, listPrefix } = this.keyPattern(keys);
    grantee.grantPrincipal.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['s3:DeleteObject'], resources: [this.bucket.arnForObjects(objects)] }));
    grantee.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListBucket'],
        resources: [this.bucket.bucketArn],
        // Without a fixed prefix (a pattern starting with `*`), the whole bucket: a listing without a
        // prefix has no `s3:prefix` and the condition would reject it.
        conditions: listPrefix === '' ? undefined : { StringLike: { 's3:prefix': [`${listPrefix}*`] } },
      }),
    );
  }

  /**
   * Notifies a queue of every created file, filtered by prefix and suffix. The rule is created in the
   * queue's stack, on the `default` bus (S3 publishes to no other). The message is EventBridge's
   * `Object Created` event: the key, not encoded, is in `detail.object.key`.
   */
  notifyObjectCreated(queue: sqs.IQueue | QueueConsumer, options: ObjectCreatedOptions = {}): events.Rule {
    const { prefix, suffix } = options;
    for (const [name, value] of [['prefix', prefix], ['suffix', suffix]] as const) {
      if (value !== undefined && value.length === 0) throw new Error(messages(this).emptyFilter(this.node.path, name));
    }
    const scope: Construct = queue;
    const base = `ObjectCreated${Names.uniqueId(this)}`;
    let id = base;
    for (let index = 2; scope.node.tryFindChild(id) !== undefined; index++) id = `${base}${index}`;

    const key = keyFilter(prefix, suffix);
    return new events.Rule(scope, id, {
      description: `Files created in ${this.node.path}${prefix === undefined ? '' : ` ${prefix}`}${suffix === undefined ? '' : ` *${suffix}`}`,
      eventPattern: {
        source: ['aws.s3'],
        detailType: ['Object Created'],
        detail: { bucket: { name: [this.bucket.bucketName] }, ...(key === undefined ? {} : { object: { key } }) },
      },
      targets: [new targets.SqsQueue(queue instanceof QueueConsumer ? queue.queue : queue, { deadLetterQueue: options.deadLetterQueue })],
    });
  }

  private keyPattern(keys: string): { objects: string; listPrefix: string } {
    if (keys.length === 0) throw new Error(messages(this).noKeys(this.node.path));
    if (keys.startsWith('/')) throw new Error(messages(this).leadingSlash(this.node.path, keys));
    if (!keys.includes('*')) return { objects: `${keys}*`, listPrefix: keys };
    return { objects: keys, listPrefix: keys.slice(0, keys.indexOf('*')) };
  }
}

function validExpirations(scope: Construct, expirations: readonly FileExpiration[]): readonly FileExpiration[] {
  const text = messages(scope);
  const path = scope.node.path;
  if (expirations.length === 0) throw new Error(text.noExpirations(path));
  const seen = new Set<string>();
  for (const { prefix, days } of expirations) {
    if (prefix.startsWith('/')) throw new Error(text.leadingSlash(path, prefix));
    if (prefix.includes('*')) throw new Error(text.wildcardPrefix(path, prefix));
    if (!Number.isInteger(days) || days < 1) throw new Error(text.days(path, prefix, days));
    if (seen.has(prefix)) throw new Error(text.duplicate(path, prefix));
    seen.add(prefix);
  }
  return [...expirations];
}

/** EventBridge filter for the key: prefix, suffix or both (with a wildcard in between). */
export function keyFilter(prefix: string | undefined, suffix: string | undefined): string[] | undefined {
  if (prefix !== undefined && suffix !== undefined) {
    const literal = (text: string) => text.replace(/[\\*]/g, '\\$&');
    return events.Match.wildcard(`${literal(prefix)}*${literal(suffix)}`);
  }
  if (prefix !== undefined) return events.Match.prefix(prefix);
  if (suffix !== undefined) return events.Match.suffix(suffix);
  return undefined;
}
