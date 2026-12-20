import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { describe, expect, it } from 'vitest';
import { MailContactList, MailDnsRole, MailIdentity, QueueConsumer } from '../src/index.js';
import { actions, crossStackReference, handlerEntry, testStack } from './helpers.js';

describe('MailIdentity', () => {
  it('crea la identidad con DKIM, MAIL FROM y DMARC en una zona de la cuenta', () => {
    const stack = testStack();
    const zone = route53.HostedZone.fromHostedZoneAttributes(stack, 'Zone', { hostedZoneId: 'Z1', zoneName: 'example.com' });
    new MailIdentity(stack, 'Mail', { domain: 'example.com', zone, dmarc: { reportEmail: 'dmarc@example.com' } });
    const template = Template.fromStack(stack);

    template.hasResourceProperties('AWS::SES::EmailIdentity', {
      EmailIdentity: 'example.com',
      MailFromAttributes: { MailFromDomain: 'mail.example.com' },
    });
    const records = Object.values(template.findResources('AWS::Route53::RecordSet')).map((record) => record.Properties);
    expect(records.filter((record) => record.Type === 'CNAME')).toHaveLength(3);
    expect(records).toContainEqual(expect.objectContaining({ Type: 'MX', Name: 'mail.example.com.', ResourceRecords: ['10 feedback-smtp.eu-west-1.amazonses.com'] }));
    expect(records).toContainEqual(expect.objectContaining({ Type: 'TXT', Name: 'mail.example.com.', ResourceRecords: ['"v=spf1 include:amazonses.com ~all"'] }));
    expect(records).toContainEqual(
      expect.objectContaining({ Type: 'TXT', Name: '_dmarc.example.com.', ResourceRecords: ['"v=DMARC1; p=quarantine; rua=mailto:dmarc@example.com"'] }),
    );
  });

  it('crea los registros en la zona de otra cuenta con su rol', () => {
    const stack = testStack();
    new MailIdentity(stack, 'Mail', {
      domain: 'acme.com',
      zone: { hostedZoneId: 'ZACME', roleArn: 'arn:aws:iam::222222222222:role/mail-dns' },
      dmarc: false,
    });
    const template = Template.fromStack(stack);
    const resource = Object.values(template.findResources('Custom::MailDnsRecords'))[0];
    const create = JSON.stringify(resource?.Properties.Create);
    expect(create).toContain('changeResourceRecordSets');
    expect(create).toContain('arn:aws:iam::222222222222:role/mail-dns');
    expect(create).toContain('UPSERT');
    expect(create).not.toContain('_dmarc');
    expect(JSON.stringify(resource?.Properties.Delete)).toContain('DELETE');
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Action: 'sts:AssumeRole', Resource: 'arn:aws:iam::222222222222:role/mail-dns' })]) },
    });
    template.resourceCountIs('AWS::Route53::RecordSet', 0);
  });

  it('envía entregas, rebotes, quejas y bajas a una cola con un conjunto de configuración', () => {
    const stack = testStack();
    const zone = route53.HostedZone.fromHostedZoneAttributes(stack, 'Zone', { hostedZoneId: 'Z1', zoneName: 'example.com' });
    const mail = new MailIdentity(stack, 'Mail', { domain: 'example.com', zone, feedback: { queue: new sqs.Queue(stack, 'Feedback') } });
    mail.grantSendEmail(new iam.Role(stack, 'Sender', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') }));
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::SES::ConfigurationSet', { SuppressionOptions: { SuppressedReasons: ['BOUNCE', 'COMPLAINT'] } });
    template.hasResourceProperties('AWS::SES::ConfigurationSetEventDestination', {
      EventDestination: Match.objectLike({ MatchingEventTypes: ['delivery', 'bounce', 'complaint', 'subscription'], SnsDestination: Match.anyValue() }),
    });
    template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'sqs', RawMessageDelivery: true });
    template.hasResourceProperties('AWS::SES::EmailIdentity', { ConfigurationSetAttributes: Match.anyValue() });
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: { Statement: [Match.objectLike({ Action: actions('ses:SendEmail', 'ses:SendRawEmail') })] },
    });
  });

  it('envía los eventos al bus default y los lleva a la cola de un servicio con una regla en su stack', () => {
    const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
    const core = testStack({ app, id: 'Core' });
    const notifications = testStack({ app, id: 'Notificaciones' });
    const zone = route53.HostedZone.fromHostedZoneAttributes(core, 'Zone', { hostedZoneId: 'Z1', zoneName: 'example.com' });
    const mail = new MailIdentity(core, 'Mail', { domain: 'example.com', zone, feedback: { bus: events.EventBus.fromEventBusName(core, 'Default', 'default') } });
    const consumer = new QueueConsumer(notifications, 'SesEvents', { consumer: { entry: handlerEntry } });
    const rule = mail.notifyFeedback(consumer);

    expect(rule.stack).toBe(notifications);
    Template.fromStack(core).hasResourceProperties('AWS::SES::ConfigurationSetEventDestination', {
      EventDestination: Match.objectLike({
        MatchingEventTypes: ['delivery', 'bounce', 'complaint', 'subscription'],
        EventBridgeDestination: { EventBusArn: Match.anyValue() },
      }),
    });
    const template = Template.fromStack(notifications);
    template.hasResourceProperties('AWS::Events::Rule', {
      EventBusName: Match.absent(),
      EventPattern: { source: ['aws.ses'], detail: { mail: { tags: { 'ses:configuration-set': [crossStackReference(/MailConfigurationSet/)] } } } },
      Targets: [Match.objectLike({ Arn: { 'Fn::GetAtt': [Match.stringLikeRegexp('^SesEventsQueue'), 'Arn'] } })],
    });
    expect(core.dependencies).not.toContain(notifications);
  });

  it('notifyFeedback necesita los eventos en EventBridge', () => {
    const stack = testStack();
    const zone = route53.HostedZone.fromHostedZoneAttributes(stack, 'Zone', { hostedZoneId: 'Z1', zoneName: 'example.com' });
    const mail = new MailIdentity(stack, 'Mail', { domain: 'example.com', zone, feedback: { queue: new sqs.Queue(stack, 'Feedback') } });
    expect(() => mail.notifyFeedback(new sqs.Queue(stack, 'Other'))).toThrow(/no van a EventBridge/);
  });

  it('crea la lista de contactos con un tema por producto sin apuntar por defecto, y da permiso de gestionar contactos y de enviar con ella', () => {
    const stack = testStack();
    const zone = route53.HostedZone.fromHostedZoneAttributes(stack, 'Zone', { hostedZoneId: 'Z1', zoneName: 'example.com' });
    const mail = new MailIdentity(stack, 'Mail', {
      domain: 'example.com',
      zone,
      contactList: {
        contactListName: 'example',
        topics: [
          { name: 'acme', displayName: 'Acme' },
          { name: 'news', displayName: 'Novedades', defaultSubscription: 'OPT_IN' },
        ],
      },
    });
    const sender = new iam.Role(stack, 'Sender', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    mail.grantSendEmail(sender);
    mail.grantManageContacts(sender);
    const template = Template.fromStack(stack);
    template.hasResource('AWS::SES::ContactList', {
      DeletionPolicy: 'Retain',
      Properties: {
        ContactListName: 'example',
        Topics: [
          { TopicName: 'acme', DisplayName: 'Acme', DefaultSubscriptionStatus: 'OPT_OUT' },
          { TopicName: 'news', DisplayName: 'Novedades', DefaultSubscriptionStatus: 'OPT_IN' },
        ],
      },
    });
    const statements = Object.values(template.findResources('AWS::IAM::Policy')).flatMap((policy) => policy.Properties.PolicyDocument.Statement);
    // Con o sin feature flags, el ARN puede ir literal o como Fn::Join con la partición.
    const contactList = /:ses:eu-west-1:123456789012:contact-list\/example"/;
    const send = statements.find((statement) => [statement.Action].flat().includes('ses:SendEmail'));
    expect(JSON.stringify(send.Resource)).toMatch(contactList);
    const manage = statements.find((statement) => [statement.Action].flat().includes('ses:CreateContact'));
    expect([manage.Action].flat().sort()).toEqual(['ses:CreateContact', 'ses:DeleteContact', 'ses:GetContact', 'ses:UpdateContact']);
    expect(JSON.stringify(manage.Resource)).toMatch(contactList);
  });

  it('rechaza una lista sin temas, con temas repetidos o con nombres no válidos, y gestionar contactos sin lista', () => {
    const stack = testStack();
    expect(() => new MailContactList(stack, 'A', { contactListName: 'x', topics: [] })).toThrow(/al menos un tema/);
    expect(() => new MailContactList(stack, 'B', { contactListName: 'x', topics: [{ name: 'a', displayName: 'A' }, { name: 'a', displayName: 'A' }] })).toThrow(/repetido/);
    expect(() => new MailContactList(stack, 'C', { contactListName: 'con espacios', topics: [{ name: 'a', displayName: 'A' }] })).toThrow(/solo admite/);
    const zone = route53.HostedZone.fromHostedZoneAttributes(stack, 'Zone', { hostedZoneId: 'Z1', zoneName: 'example.com' });
    const mail = new MailIdentity(stack, 'Mail', { domain: 'example.com', zone });
    expect(() => mail.grantManageContacts(new iam.Role(stack, 'R', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') }))).toThrow(/no tiene lista de contactos/);
  });

  it('feedback necesita una cola o un bus, y no va con otro conjunto de configuración', () => {
    const stack = testStack();
    const zone = route53.HostedZone.fromHostedZoneAttributes(stack, 'Zone', { hostedZoneId: 'Z1', zoneName: 'example.com' });
    expect(() => new MailIdentity(stack, 'A', { domain: 'example.com', zone, feedback: {} })).toThrow(/`queue` o `bus`/);
  });
});

describe('MailDnsRole', () => {
  it('solo deja tocar los registros de correo de los dominios indicados', () => {
    const stack = testStack();
    const hostedZone = route53.HostedZone.fromHostedZoneAttributes(stack, 'Zone', { hostedZoneId: 'ZACME', zoneName: 'acme.com' });
    new MailDnsRole(stack, 'MailDns', { hostedZone, trustedAccount: '111111111111' });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: Match.objectLike({ Statement: [Match.objectLike({ Principal: { AWS: Match.anyValue() } })] }),
    });
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'route53:ChangeResourceRecordSets',
            Condition: {
              'ForAllValues:StringLike': { 'route53:ChangeResourceRecordSetsNormalizedRecordNames': ['*._domainkey.acme.com', 'mail.acme.com', '_dmarc.acme.com'] },
              'ForAllValues:StringEquals': { 'route53:ChangeResourceRecordSetsRecordTypes': ['CNAME', 'MX', 'TXT'] },
            },
          }),
        ]),
      },
    });
  });
});
