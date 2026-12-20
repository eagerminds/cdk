import { AspectPriority, Aspects, CfnResource, RemovalPolicies, RemovalPolicy, Stack, Token, type IAspect } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct, type IConstruct } from 'constructs';

/**
 * Hace desechable todo lo que hay dentro de `scope` (un `Stage`, un stack o cualquier constructo): al
 * borrar sus stacks (`cdk destroy`) se borra todo, también lo que guarda datos, sin dejar nada en la
 * cuenta. Para entornos de prueba que se crean y se borran; nunca en uno con datos de verdad.
 *
 * - Todo se borra con su stack (`RemovalPolicy.DESTROY`), aunque una pieza diga que se conserva
 *   (`removalPolicy`, `logRemovalPolicy`).
 * - Los buckets se vacían antes de borrarlos, con todas sus versiones.
 * - Las tablas de DynamoDB y los grupos de usuarios de Cognito, sin protección contra borrado.
 * - Las claves KMS se borran a los 7 días, el mínimo que admite KMS.
 * - Las funciones Lambda sin grupo de logs propio, como la que CDK usa para vaciar los buckets,
 *   escriben en uno del stack, que se borra después de ellas y de su rol: si no, Lambda crea uno que
 *   nadie borra.
 *
 * Se aplica al generar las plantillas, así que da igual llamarlo antes o después de crear las piezas.
 * Solo pueden quedar grupos de logs de Lambdas: los de las que CDK crea después, al resolver las
 * referencias entre regiones (`crossRegionReferences`, por ejemplo con un certificado en us-east-1), y
 * los de recursos personalizados del proyecto con su propio grupo (`logGroup`) y un rol que puede
 * crear grupos, como el que les da CDK.
 *
 * ```ts
 * const stage = new Stage(app, 'dev', { env });
 * makeDisposable(stage);
 * ```
 */
export function makeDisposable(scope: IConstruct): void {
  RemovalPolicies.of(scope).destroy();
  Aspects.of(scope).add(new DisposableResources(), { priority: AspectPriority.MUTATING });
}

/** Quita lo que impide borrar un recurso con su stack, además de su `DeletionPolicy`. */
class DisposableResources implements IAspect {
  visit(node: IConstruct): void {
    if (!CfnResource.isCfnResource(node)) return;
    switch (node.cfnResourceType) {
      case 'AWS::S3::Bucket':
        if (s3.CfnBucket.isCfnBucket(node)) emptyBeforeDeleting(node);
        break;
      case 'AWS::DynamoDB::Table':
        node.addPropertyOverride('DeletionProtectionEnabled', false);
        break;
      case 'AWS::DynamoDB::GlobalTable':
        for (let index = 0; index < replicaCount(node); index++) node.addPropertyOverride(`Replicas.${index}.DeletionProtectionEnabled`, false);
        break;
      case 'AWS::Cognito::UserPool':
        node.addPropertyOverride('DeletionProtection', 'INACTIVE');
        break;
      case 'AWS::KMS::Key':
        node.addPropertyOverride('PendingWindowInDays', 7);
        break;
      case 'AWS::Lambda::Function':
        logToStack(node);
        break;
    }
  }
}

/**
 * Vacía el bucket al borrarlo, con la Lambda de CDK (`autoDeleteObjects`). Esa Lambda se crea ahora,
 * al recorrer el árbol, y CDK vuelve a recorrerlo hasta que no cambia: también lleva sus logs al stack.
 */
function emptyBeforeDeleting(bucket: s3.CfnBucket): void {
  // El mixin cuelga su recurso del L2 si el bucket es el de uno, y no admite aplicarse dos veces.
  const owner = bucket.node.scope?.node.defaultChild === bucket ? bucket.node.scope : bucket;
  if (owner.node.tryFindChild('AutoDeleteObjectsCustomResource') === undefined) new s3.mixins.BucketAutoDeleteObjects().applyTo(bucket);
}

/** Las réplicas de una tabla global: la de la región del stack y las que se añadan. */
function replicaCount(table: CfnResource): number {
  const replicas = dynamodb.CfnGlobalTable.isCfnGlobalTable(table) ? Stack.of(table).resolve(table.replicas) : undefined;
  return Array.isArray(replicas) ? replicas.length : 1;
}

/**
 * Lleva los logs de una función a un grupo del stack que CloudFormation borra después de la función y
 * de su rol. Lambda entrega los logs de las últimas invocaciones (las que borran sus recursos) unos
 * segundos después, cuando la función ya puede estar borrada, y crea el grupo si no existe: las
 * funciones de CDK pueden hacerlo (`logs:CreateLogGroup`, de `AWSLambdaBasicExecutionRole`). Con el
 * rol borrado antes que el grupo, nadie lo vuelve a crear. No sirve el grupo que crea CDK con el
 * feature flag `useCdkManagedLogGroup` (`/aws/lambda/<función>`): se borra antes que la función.
 */
function logToStack(fn: CfnResource): void {
  if (hasLogGroup(fn)) return;
  const scope = fn.node.scope;
  const id = `${fn.node.id}Logs`;
  if (scope === undefined || scope.node.tryFindChild(id) !== undefined) return;
  const logGroup = new logs.LogGroup(scope, id, { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY });
  fn.addPropertyOverride('LoggingConfig.LogGroup', logGroup.logGroupName);
  roleOf(fn)?.addResourceDependency(logGroup.node.defaultChild as CfnResource);
}

/** El rol de la función, si está en su stack: el de su `lambda.Function` o el de un proveedor de CDK. */
function roleOf(fn: CfnResource): CfnResource | undefined {
  const scope = fn.node.scope;
  const role: unknown = (scope as { role?: unknown } | undefined)?.role;
  const found = Construct.isConstruct(role) ? role : scope?.node.tryFindChild('Role');
  const resource = found === undefined || CfnResource.isCfnResource(found) ? found : found.node.defaultChild;
  if (resource === undefined || !CfnResource.isCfnResource(resource) || resource.cfnResourceType !== 'AWS::IAM::Role') return undefined;
  return Stack.of(resource) === Stack.of(fn) ? resource : undefined;
}

/** Si la función ya escribe en un grupo propio (`LoggingConfig`), como las `NodeFunction`. Las de los proveedores de CDK nunca lo tienen. */
function hasLogGroup(fn: CfnResource): boolean {
  if (!lambda.CfnFunction.isCfnFunction(fn) || fn.loggingConfig === undefined) return false;
  return Token.isUnresolved(fn.loggingConfig) || (fn.loggingConfig as lambda.CfnFunction.LoggingConfigProperty).logGroup !== undefined;
}
