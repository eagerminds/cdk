import { Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import type { IConstruct } from 'constructs';
import { describe, expect, it } from 'vitest';
import { exampleApp } from './example-app.js';

/**
 * What the AWS Solutions rules (cdk-nag) flag and the library does on purpose, with its reason.
 * Each exception goes on the construct that causes it, so the same rule elsewhere still fails.
 */
const ACKNOWLEDGED: readonly { readonly path: RegExp; readonly id: string; readonly reason: string }[] = [
  { path: /^Core\/(Exports|AccountSite|Trail)\/Bucket$/, id: 'AwsSolutions-S1', reason: 'S3 access logs need a project log bucket; CloudTrail already records administration.' },
  { path: /^Core\/People\/UserPool$/, id: 'AwsSolutions-COG1', reason: '12 characters with uppercase, lowercase and digits, no required symbols: NIST SP 800-63B advises against composition rules.' },
  { path: /^Core\/People\/UserPool$/, id: 'AwsSolutions-COG2', reason: 'In the people variant the second factor is optional; in the administrators one, required.' },
  { path: /^Core\/People\/UserPool$/, id: 'AwsSolutions-COG8', reason: 'Essentials plan: each project decides on the threat protection of the Plus plan.' },
  { path: /\/(Handler|Consumer|Publisher)\/Role$/, id: 'AwsSolutions-IAM5[Resource::*]', reason: 'X-Ray (xray:PutTraceSegments) and Step Functions log delivery only accept Resource *.' },
  { path: /^Entitlements\/Events\/Consumer\/Role$/, id: 'AwsSolutions-IAM5[Resource::<ExportsBucket54D5CE64.Arn>/exports/*/entitlements.json]', reason: 'Each service only writes its own file of each export.' },
  { path: /^Entitlements\/Api\/Route/, id: 'AwsSolutions-APIG4', reason: 'The service checks the tokens; ApiService accepts an API Gateway authorizer (authorizer).' },
  { path: /^Entitlements\/Outbox\/Publisher$/, id: 'AwsSolutions-SF1', reason: 'The outbox logs errors: logging everything would duplicate every published event in CloudWatch Logs.' },
  { path: /^Entitlements\/Outbox\/DeadLetterQueue$/, id: 'AwsSolutions-SQS3', reason: 'It is the Pipe dead-letter queue (DeadLetterConfig), which the rule does not recognize.' },
  { path: /^Web\/Account\/Distribution$/, id: 'AwsSolutions-CFR1', reason: 'Each project decides on geographic restrictions.' },
  { path: /^Web\/Account\/Distribution$/, id: 'AwsSolutions-CFR2', reason: 'Each project decides on WAF (it costs per distribution).' },
  { path: /^Web\/Account\/Distribution$/, id: 'AwsSolutions-CFR3', reason: 'Access logs need a project bucket: StaticSite turns them on with logBucket.' },
  { path: /^Web\/Custom::CDKBucketDeployment/, id: 'AwsSolutions-IAM4', reason: 'The BucketDeployment function belongs to aws-cdk-lib.' },
  { path: /^Web\/Custom::CDKBucketDeployment/, id: 'AwsSolutions-IAM5', reason: 'The BucketDeployment function belongs to aws-cdk-lib.' },
  { path: /^Web\/Custom::CDKBucketDeployment/, id: 'AwsSolutions-L1', reason: 'The BucketDeployment function belongs to aws-cdk-lib, which picks its runtime.' },
];

function acknowledge(root: IConstruct): void {
  for (const { path, id, reason } of ACKNOWLEDGED) {
    const constructs = root.node.findAll().filter((construct) => path.test(construct.node.path));
    if (constructs.length === 0) throw new Error(`No construct at ${path} for ${id}: remove the exception.`);
    for (const construct of constructs) Validations.of(construct).acknowledge({ id, reason });
  }
}

describe('an application with every construct', () => {
  it('synthesizes the stacks without circular references: services and websites point to the stateful one, never the other way round', () => {
    const { app, stacks } = exampleApp();
    const [core, entitlements, accounts, web] = stacks;
    expect(() => app.synth()).not.toThrow();
    for (const stack of [entitlements, accounts, web]) {
      expect(stack?.dependencies).toContain(core);
      expect(core?.dependencies).not.toContain(stack);
    }
  });

  it('passes the cdk-nag AWS Solutions rules, except the justified exceptions', () => {
    const { app } = exampleApp();
    acknowledge(app);
    const report = new AwsSolutionsChecks(app).validateScope(app);
    const findings = report.violations.flatMap((violation) =>
      violation.violatingResources.map((resource) => `${violation.ruleName} at ${(resource as { constructPath?: string }).constructPath ?? resource.resourceLogicalId}`),
    );
    expect(findings).toEqual([]);
  });
});
