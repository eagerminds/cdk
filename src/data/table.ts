import { RemovalPolicy } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Construct } from 'constructs';

/** Un atributo de clave: nombre y tipo. Por defecto, texto (`S`). */
export type KeyAttribute = string | { readonly name: string; readonly type: 'S' | 'N' | 'B' };

export interface TableIndex {
  readonly name: string;
  readonly partitionKey: KeyAttribute;
  readonly sortKey?: KeyAttribute;
  /** Atributos que se copian al índice: todos (`ALL`, por defecto), solo las claves, o una lista. */
  readonly projection?: 'ALL' | 'KEYS_ONLY' | readonly string[];
}

export interface TableProps {
  /** Nombre de la tabla. Por defecto, uno generado. */
  readonly tableName?: string;
  /** Índices secundarios globales. */
  readonly indexes?: readonly TableIndex[];
  /** Atributo con la fecha de caducidad (segundos desde 1970), para borrar elementos con TTL. */
  readonly timeToLiveAttribute?: string;
  /** Activa DynamoDB Streams con la imagen nueva de cada elemento (lo usa {@link Outbox}). Por defecto, no. */
  readonly stream?: boolean;
  /** Recuperación a un momento dado. Por defecto, activa. */
  readonly pointInTimeRecovery?: boolean;
  /** Días que se pueden recuperar (1 a 35). Por defecto, 35. */
  readonly recoveryPeriodInDays?: number;
  /** Protección contra borrado. Por defecto, activa. */
  readonly deletionProtection?: boolean;
  /** Qué pasa con la tabla al quitarla del stack. Por defecto, se conserva. */
  readonly removalPolicy?: RemovalPolicy;
  /** Clave KMS propia. Por defecto, la de DynamoDB (la tabla siempre va cifrada). */
  readonly encryptionKey?: kms.IKey;
}

export interface GrantWriteOptions {
  /**
   * Prefijos de la clave de partición (`PK`) cuyos elementos el rol no puede modificar ni borrar, por
   * ejemplo `['AUDIT#']`: sí puede añadirlos y leerlos. Lo impide IAM con `dynamodb:LeadingKeys`.
   *
   * IAM no distingue un `PutItem` que añade de uno que sobrescribe: el servicio tiene que añadir con
   * la condición `attribute_not_exists(PK)`.
   */
  readonly protectedPrefixes?: readonly string[];
}

/** Acciones que modifican o borran un elemento existente. */
const MODIFY_ACTIONS = ['dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem', 'dynamodb:PartiQLUpdate', 'dynamodb:PartiQLDelete'];

/**
 * Tabla de DynamoDB bajo demanda con clave `PK`/`SK` y las protecciones de una tabla con datos:
 * recuperación a un momento dado, protección contra borrado y política de retención. Va en un stack
 * con estado, separado del código.
 *
 * ```ts
 * const table = new Table(this, 'Permisos', { timeToLiveAttribute: 'expiresAt', stream: true });
 * table.grantReadWrite(service, { protectedPrefixes: ['AUDIT#'] });
 * ```
 */
export class Table extends Construct {
  readonly table: dynamodb.TableV2;
  /** Si la tabla tiene Streams. */
  readonly streamEnabled: boolean;

  constructor(scope: Construct, id: string, props: TableProps = {}) {
    super(scope, id);
    const recoveryPeriodInDays = props.recoveryPeriodInDays ?? 35;
    if (recoveryPeriodInDays < 1 || recoveryPeriodInDays > 35) throw new Error(`${this.node.path}: \`recoveryPeriodInDays\` va de 1 a 35.`);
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

  /** ARN del Stream, si la tabla se creó con `stream: true`. */
  get tableStreamArn(): string | undefined {
    return this.streamEnabled ? this.table.tableStreamArn : undefined;
  }

  /** Lectura de la tabla y sus índices. */
  grantRead(grantee: iam.IGrantable): iam.Grant {
    return this.table.grantReadData(grantee);
  }

  /** Lectura y escritura de la tabla y sus índices, con prefijos protegidos opcionales. */
  grantReadWrite(grantee: iam.IGrantable, options: GrantWriteOptions = {}): iam.Grant {
    const grant = this.table.grantReadWriteData(grantee);
    if (options.protectedPrefixes !== undefined && options.protectedPrefixes.length > 0) {
      this.protectPrefixes(grantee, options.protectedPrefixes);
    }
    return grant;
  }

  /**
   * Impide al rol modificar o borrar los elementos cuya clave de partición empieza por alguno de los
   * prefijos: una denegación explícita, que gana a cualquier permiso que tenga o se le dé después.
   */
  protectPrefixes(grantee: iam.IGrantable, prefixes: readonly string[]): void {
    if (prefixes.length === 0 || prefixes.some((prefix) => prefix.length === 0)) {
      throw new Error(`${this.node.path}: los prefijos protegidos no pueden estar vacíos.`);
    }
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
