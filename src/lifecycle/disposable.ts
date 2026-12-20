import { AspectPriority, Aspects, CfnResource, RemovalPolicies, RemovalPolicy, Stack, Token, type IAspect } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct, type IConstruct } from 'constructs';

/**
 * Makes everything inside `scope` (a `Stage`, a stack or any construct) disposable: deleting its
 * stacks (`cdk destroy`) deletes everything, including what stores data, leaving nothing in the
 * account. For test environments that are created and deleted; never in one with real data.
 *
 * - Everything is deleted with its stack (`RemovalPolicy.DESTROY`), even if a construct says it is
 *   kept (`removalPolicy`, `logRemovalPolicy`).
 * - Buckets are emptied before they are deleted, with all their versions.
 * - DynamoDB tables and Cognito user pools, without deletion protection.
 * - KMS keys are deleted after 7 days, the minimum KMS allows.
 * - Lambda functions without a log group of their own, like the one CDK uses to empty buckets, write
 *   to one of the stack, deleted after them and their role: otherwise Lambda creates one that nobody
 *   deletes.
 *
 * It is applied when the templates are synthesized, so it does not matter whether it is called before
 * or after creating the constructs. Only Lambda log groups can be left behind: those of the functions
 * CDK creates later, when resolving cross-region references (`crossRegionReferences`, for example with
 * a certificate in us-east-1), and those of the project's custom resources with their own group
 * (`logGroup`) and a role that can create groups, like the one CDK gives them.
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

/** Removes what prevents deleting a resource with its stack, besides its `DeletionPolicy`. */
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
 * Empties the bucket when it is deleted, with CDK's function (`autoDeleteObjects`). That function is
 * created now, while walking the tree, and CDK walks it again until it stops changing: its logs also
 * go to the stack.
 */
function emptyBeforeDeleting(bucket: s3.CfnBucket): void {
  // The mixin hangs its resource from the L2 if the bucket belongs to one, and cannot be applied twice.
  const owner = bucket.node.scope?.node.defaultChild === bucket ? bucket.node.scope : bucket;
  if (owner.node.tryFindChild('AutoDeleteObjectsCustomResource') === undefined) new s3.mixins.BucketAutoDeleteObjects().applyTo(bucket);
}

/** The replicas of a global table: the one in the stack's region and any added ones. */
function replicaCount(table: CfnResource): number {
  const replicas = dynamodb.CfnGlobalTable.isCfnGlobalTable(table) ? Stack.of(table).resolve(table.replicas) : undefined;
  return Array.isArray(replicas) ? replicas.length : 1;
}

/**
 * Sends a function's logs to a group of the stack that CloudFormation deletes after the function and
 * its role. Lambda delivers the logs of the last invocations (the ones that delete its resources) a few
 * seconds later, when the function may already be deleted, and creates the group if it does not exist:
 * CDK's functions can do it (`logs:CreateLogGroup`, from `AWSLambdaBasicExecutionRole`). With the role
 * deleted before the group, nobody creates it again. The group CDK creates with the
 * `useCdkManagedLogGroup` feature flag (`/aws/lambda/<function>`) does not work: it is deleted before
 * the function.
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

/** The function's role, if it is in its stack: that of its `lambda.Function` or of a CDK provider. */
function roleOf(fn: CfnResource): CfnResource | undefined {
  const scope = fn.node.scope;
  const role: unknown = (scope as { role?: unknown } | undefined)?.role;
  const found = Construct.isConstruct(role) ? role : scope?.node.tryFindChild('Role');
  const resource = found === undefined || CfnResource.isCfnResource(found) ? found : found.node.defaultChild;
  if (resource === undefined || !CfnResource.isCfnResource(resource) || resource.cfnResourceType !== 'AWS::IAM::Role') return undefined;
  return Stack.of(resource) === Stack.of(fn) ? resource : undefined;
}

/** Whether the function already writes to a group of its own (`LoggingConfig`), like `NodeFunction`. CDK providers' functions never have one. */
function hasLogGroup(fn: CfnResource): boolean {
  if (!lambda.CfnFunction.isCfnFunction(fn) || fn.loggingConfig === undefined) return false;
  return Token.isUnresolved(fn.loggingConfig) || (fn.loggingConfig as lambda.CfnFunction.LoggingConfigProperty).logGroup !== undefined;
}
