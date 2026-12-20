import { RemovalPolicy } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as iam from 'aws-cdk-lib/aws-iam';
import { describe, expect, it } from 'vitest';
import { Table } from '../src/index.js';
import { actions, testStack } from './helpers.js';

describe('Table', () => {
  it('crea una tabla bajo demanda PK/SK con recuperación, protección contra borrado y retención', () => {
    const stack = testStack();
    new Table(stack, 'Table');
    const template = Template.fromStack(stack);
    template.hasResource('AWS::DynamoDB::GlobalTable', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: Match.objectLike({
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [
          { AttributeName: 'PK', KeyType: 'HASH' },
          { AttributeName: 'SK', KeyType: 'RANGE' },
        ],
        Replicas: [
          Match.objectLike({
            DeletionProtectionEnabled: true,
            PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true, RecoveryPeriodInDays: 35 },
          }),
        ],
      }),
    });
  });

  it('añade TTL, Streams con la imagen nueva e índices', () => {
    const stack = testStack();
    const table = new Table(stack, 'Table', {
      timeToLiveAttribute: 'expiresAt',
      stream: true,
      indexes: [
        { name: 'GSI1', partitionKey: 'GSI1PK', sortKey: { name: 'GSI1SK', type: 'N' } },
        { name: 'ByEmail', partitionKey: 'email', projection: ['name'] },
      ],
    });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
      TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
      StreamSpecification: { StreamViewType: 'NEW_IMAGE' },
      GlobalSecondaryIndexes: [
        Match.objectLike({ IndexName: 'GSI1', Projection: { ProjectionType: 'ALL' } }),
        Match.objectLike({ IndexName: 'ByEmail', Projection: { ProjectionType: 'INCLUDE', NonKeyAttributes: ['name'] } }),
      ],
      AttributeDefinitions: Match.arrayWith([{ AttributeName: 'GSI1SK', AttributeType: 'N' }]),
    });
    expect(table.tableStreamArn).toBeDefined();
  });

  it('se puede relajar la protección explícitamente (por ejemplo, en desarrollo)', () => {
    const stack = testStack();
    new Table(stack, 'Table', { deletionProtection: false, pointInTimeRecovery: false, removalPolicy: RemovalPolicy.DESTROY });
    Template.fromStack(stack).hasResource('AWS::DynamoDB::GlobalTable', {
      DeletionPolicy: 'Delete',
      Properties: Match.objectLike({
        Replicas: [Match.objectLike({ DeletionProtectionEnabled: false, PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: false } })],
      }),
    });
  });

  it('da lectura o lectura y escritura', () => {
    const stack = testStack();
    const table = new Table(stack, 'Table');
    const reader = new iam.Role(stack, 'Reader', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    table.grantRead(reader);
    const template = Template.fromStack(stack);
    const statements = Object.values(template.findResources('AWS::IAM::Policy')).flatMap((policy) => policy.Properties.PolicyDocument.Statement);
    const actions = statements.flatMap((statement: { Action: string[] }) => statement.Action);
    expect(actions).toContain('dynamodb:GetItem');
    expect(actions).toContain('dynamodb:Query');
    expect(actions).not.toContain('dynamodb:PutItem');
  });

  it('impide modificar o borrar los elementos con un prefijo protegido', () => {
    const stack = testStack();
    const table = new Table(stack, 'Table');
    const writer = new iam.Role(stack, 'Writer', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    table.grantReadWrite(writer, { protectedPrefixes: ['AUDIT#'] });
    Template.fromStack(stack).hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Effect: 'Allow', Action: Match.arrayWith(['dynamodb:PutItem']) }),
          Match.objectLike({
            Effect: 'Deny',
            Action: actions('dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem', 'dynamodb:PartiQLUpdate', 'dynamodb:PartiQLDelete'),
            Condition: { 'ForAnyValue:StringLike': { 'dynamodb:LeadingKeys': ['AUDIT#*'] } },
          }),
        ]),
      },
    });
  });

  it('rechaza un prefijo protegido vacío y un periodo de recuperación fuera de rango', () => {
    const stack = testStack();
    const table = new Table(stack, 'Table');
    const role = new iam.Role(stack, 'Role', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    expect(() => table.protectPrefixes(role, [''])).toThrow(/no pueden estar vacíos/);
    expect(() => new Table(stack, 'Other', { recoveryPeriodInDays: 40 })).toThrow(/va de 1 a 35/);
  });
});
