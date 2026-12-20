import { RemovalPolicy } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Construct } from 'constructs';
import { catalog } from '../i18n/language.js';

const messages = catalog({
  en: {
    recoveryPeriod: (path: string) => `${path}: \`recoveryPeriodInDays\` goes from 1 to 35.`,
    emptyPrefixes: (path: string) => `${path}: the protected prefixes cannot be empty.`,
  },
  es: {
    recoveryPeriod: (path: string) => `${path}: \`recoveryPeriodInDays\` va de 1 a 35.`,
    emptyPrefixes: (path: string) => `${path}: los prefijos protegidos no pueden estar vacíos.`,
  },
});

/** A key attribute: name and type. Default: string (`S`). */
export type KeyAttribute = string | { readonly name: string; readonly type: 'S' | 'N' | 'B' };

export interface TableIndex {
  readonly name: string;
  readonly partitionKey: KeyAttribute;
  readonly sortKey?: KeyAttribute;
  /** Attributes copied to the index: all (`ALL`, the default), only the keys, or a list. */
  readonly projection?: 'ALL' | 'KEYS_ONLY' | readonly string[];
}

export interface TableProps {
  /** Table name. Default: a generated one. */
  readonly tableName?: string;
  /** Global secondary indexes. */
  readonly indexes?: readonly TableIndex[];
  /** Attribute with the expiry date (seconds since 1970), to delete items with TTL. */
  readonly timeToLiveAttribute?: string;
  /** Turns on DynamoDB Streams with the new image of each item (used by {@link Outbox}). Default: no. */
  readonly stream?: boolean;
  /** Point-in-time recovery. Default: on. */
  readonly pointInTimeRecovery?: boolean;
  /** Days that can be recovered (1 to 35). Default: 35. */
  readonly recoveryPeriodInDays?: number;
  /** Deletion protection. Default: on. */
  readonly deletionProtection?: boolean;
  /** What happens to the table when it is removed from the stack. Default: it is kept. */
  readonly removalPolicy?: RemovalPolicy;
  /** Customer KMS key. Default: DynamoDB's (the table is always encrypted). */
  readonly encryptionKey?: kms.IKey;
}

export interface GrantWriteOptions {
  /**
   * Prefixes of the partition key (`PK`) whose items the role cannot modify or delete, for example
   * `['AUDIT#']`: it can still add and read them. IAM prevents it with `dynamodb:LeadingKeys`.
   *
   * IAM does not tell a `PutItem` that adds from one that overwrites: the service has to add with the
   * condition `attribute_not_exists(PK)`.
   */
  readonly protectedPrefixes?: readonly string[];
}

/** Actions that modify or delete an existing item. */
const MODIFY_ACTIONS = ['dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem', 'dynamodb:PartiQLUpdate', 'dynamodb:PartiQLDelete'];

/**
 * An on-demand DynamoDB table with a `PK`/`SK` key and the protections of a table with data:
 * point-in-time recovery, deletion protection and a retain policy. It goes in a stateful stack,
 * separate from the code.
 *
 * ```ts
 * const table = new Table(this, 'Entitlements', { timeToLiveAttribute: 'expiresAt', stream: true });
 * table.grantReadWrite(service, { protectedPrefixes: ['AUDIT#'] });
 * ```
 */
export class Table extends Construct {
  readonly table: dynamodb.TableV2;
  /** Whether the table has Streams. */
  readonly streamEnabled: boolean;

  constructor(scope: Construct, id: string, props: TableProps = {}) {
    super(scope, id);
    const recoveryPeriodInDays = props.recoveryPeriodInDays ?? 35;
    if (recoveryPeriodInDays < 1 || recoveryPeriodInDays > 35) throw new Error(messages(this).recoveryPeriod(this.node.path));
    const pointInTimeRecovery = props.pointInTimeRecovery ?? true;
    this.streamEnabled = props.stream === true;

    this.table = new dynamodb.TableV2(this, 'Table', {
      tableName: props.tableName,
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      globalSecondaryIndexes: props.indexes?.map((index) => ({
        indexName: index.name,
        partitionKey: attribute(index.partitionKey),
        sortKey: index.sortKey === undefined ? undefined : attribute(index.sortKey),
        ...projection(index.projection),
      })),
      timeToLiveAttribute: props.timeToLiveAttribute,
      dynamoStream: props.stream ? dynamodb.StreamViewType.NEW_IMAGE : undefined,
      pointInTimeRecoverySpecification: pointInTimeRecovery
        ? { pointInTimeRecoveryEnabled: true, recoveryPeriodInDays }
        : { pointInTimeRecoveryEnabled: false },
      deletionProtection: props.deletionProtection ?? true,
      removalPolicy: props.removalPolicy ?? RemovalPolicy.RETAIN,
      encryption:
        props.encryptionKey === undefined
          ? dynamodb.TableEncryptionV2.dynamoOwnedKey()
          : dynamodb.TableEncryptionV2.customerManagedKey(props.encryptionKey),
    });
  }

  get tableName(): string {
    return this.table.tableName;
  }

  get tableArn(): string {
    return this.table.tableArn;
  }

  /** The Stream's ARN, if the table was created with `stream: true`. */
  get tableStreamArn(): string | undefined {
    return this.streamEnabled ? this.table.tableStreamArn : undefined;
  }

  /** Read access to the table and its indexes. */
  grantRead(grantee: iam.IGrantable): iam.Grant {
    return this.table.grantReadData(grantee);
  }

  /** Read and write access to the table and its indexes, with optional protected prefixes. */
  grantReadWrite(grantee: iam.IGrantable, options: GrantWriteOptions = {}): iam.Grant {
    const grant = this.table.grantReadWriteData(grantee);
    if (options.protectedPrefixes !== undefined && options.protectedPrefixes.length > 0) {
      this.protectPrefixes(grantee, options.protectedPrefixes);
    }
    return grant;
  }

  /**
   * Prevents the role from modifying or deleting the items whose partition key starts with any of the
   * prefixes: an explicit deny, which wins over any permission it has or gets later.
   */
  protectPrefixes(grantee: iam.IGrantable, prefixes: readonly string[]): void {
    if (prefixes.length === 0 || prefixes.some((prefix) => prefix.length === 0)) throw new Error(messages(this).emptyPrefixes(this.node.path));
    grantee.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.DENY,
        actions: MODIFY_ACTIONS,
        resources: [this.table.tableArn],
        conditions: { 'ForAnyValue:StringLike': { 'dynamodb:LeadingKeys': prefixes.map((prefix) => `${prefix}*`) } },
      }),
    );
  }
}

function attribute(key: KeyAttribute): dynamodb.Attribute {
  if (typeof key === 'string') return { name: key, type: dynamodb.AttributeType.STRING };
  const types = { S: dynamodb.AttributeType.STRING, N: dynamodb.AttributeType.NUMBER, B: dynamodb.AttributeType.BINARY } as const;
  return { name: key.name, type: types[key.type] };
}

function projection(value: TableIndex['projection']): Pick<dynamodb.GlobalSecondaryIndexPropsV2, 'projectionType' | 'nonKeyAttributes'> {
  if (value === undefined || value === 'ALL') return { projectionType: dynamodb.ProjectionType.ALL };
  if (value === 'KEYS_ONLY') return { projectionType: dynamodb.ProjectionType.KEYS_ONLY };
  return { projectionType: dynamodb.ProjectionType.INCLUDE, nonKeyAttributes: [...value] };
}
