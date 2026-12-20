import { Duration, Names, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as ses from 'aws-cdk-lib/aws-ses';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as cr from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';
import { catalog } from '../i18n/language.js';
import { QueueConsumer } from '../messaging/queue-consumer.js';

const messages = catalog({
  en: {
    listName: (path: string, name: string) => `${path}: the list name only accepts letters, digits, "_" and "-" (up to 64): "${name}".`,
    noTopics: (path: string) => `${path}: the list needs at least one topic.`,
    topicName: (path: string, name: string) => `${path}: the topic "${name}" only accepts letters, digits, "_" and "-" (up to 64).`,
    duplicateTopic: (path: string, name: string) => `${path}: the topic "${name}" is repeated.`,
    feedbackOrSet: (path: string) => `${path}: give \`feedback\` or \`configurationSet\`, not both.`,
    queueOrBus: (path: string) => `${path}: \`feedback\` needs \`queue\` or \`bus\`, one of the two.`,
    noEvents: (path: string) => `${path}: \`feedback.events\` needs at least one event.`,
    noContactList: (path: string) => `${path}: it has no contact list (\`contactList\`).`,
    notOnBus: (path: string) => `${path}: the sending events do not go to EventBridge; use \`feedback: { bus }\`.`,
    account: (path: string, account: string) => `${path}: the account is not valid: "${account}".`,
  },
  es: {
    listName: (path: string, name: string) => `${path}: el nombre de la lista solo admite letras, números, "_" y "-" (hasta 64): "${name}".`,
    noTopics: (path: string) => `${path}: la lista necesita al menos un tema.`,
    topicName: (path: string, name: string) => `${path}: el tema "${name}" solo admite letras, números, "_" y "-" (hasta 64).`,
    duplicateTopic: (path: string, name: string) => `${path}: el tema "${name}" está repetido.`,
    feedbackOrSet: (path: string) => `${path}: indica \`feedback\` o \`configurationSet\`, no los dos.`,
    queueOrBus: (path: string) => `${path}: \`feedback\` necesita \`queue\` o \`bus\`, uno de los dos.`,
    noEvents: (path: string) => `${path}: \`feedback.events\` necesita al menos un evento.`,
    noContactList: (path: string) => `${path}: no tiene lista de contactos (\`contactList\`).`,
    notOnBus: (path: string) => `${path}: los eventos de envío no van a EventBridge; usa \`feedback: { bus }\`.`,
    account: (path: string, account: string) => `${path}: la cuenta no es válida: "${account}".`,
  },
});

/** A Route 53 zone in another account, reached with a role of that account ({@link MailDnsRole}). */
export interface CrossAccountZone {
  readonly hostedZoneId: string;
  /** ARN of the role that can only touch the zone's mail records. */
  readonly roleArn: string;
}

export interface DmarcOptions {
  /** What to do with mail that fails DMARC. Default: `quarantine`. */
  readonly policy?: 'none' | 'quarantine' | 'reject';
  /** Address that receives the aggregate reports (`rua`). */
  readonly reportEmail?: string;
}

/** Sending events the configuration set sends by default: deliveries, bounces, complaints and list unsubscribes. */
export const DEFAULT_MAIL_EVENTS: readonly ses.EmailSendingEvent[] = [
  ses.EmailSendingEvent.DELIVERY,
  ses.EmailSendingEvent.BOUNCE,
  ses.EmailSendingEvent.COMPLAINT,
  ses.EmailSendingEvent.SUBSCRIPTION,
];

/** Where the sending events (deliveries, bounces, complaints and unsubscribes) go. */
export interface MailFeedbackOptions {
  /** A queue: SES publishes to an SNS topic, which delivers to the queue without an envelope. */
  readonly queue?: sqs.IQueue;
  /**
   * EventBridge's `default` bus (SES supports no other), with {@link MailIdentity.notifyFeedback} to
   * bring them to a service's queue.
   */
  readonly bus?: events.IEventBus;
  /** Default: {@link DEFAULT_MAIL_EVENTS}: deliveries, bounces, complaints and list unsubscribes. */
  readonly events?: readonly ses.EmailSendingEvent[];
}

export interface FeedbackRuleOptions {
  /** Queue for the events EventBridge fails to deliver to the queue. */
  readonly deadLetterQueue?: sqs.IQueue;
}

/** A topic of the contact list: contacts subscribe to or unsubscribe from each one. */
export interface MailTopic {
  /** Topic name, for example the product (`acme`). */
  readonly name: string;
  /** The name the person sees on the unsubscribe page. */
  readonly displayName: string;
  readonly description?: string;
  /** Whether a new contact is subscribed. Default: `OPT_OUT`: not until they subscribe. */
  readonly defaultSubscription?: 'OPT_IN' | 'OPT_OUT';
}

export interface MailContactListProps {
  /** List name. SES allows one per account and region. */
  readonly contactListName: string;
  readonly description?: string;
  /** One topic per product, for example. */
  readonly topics: readonly MailTopic[];
  /** Default: kept, since it stores who must not be written to (the unsubscribes). */
  readonly removalPolicy?: RemovalPolicy;
}

/** Actions to manage the list's contacts. */
const MANAGE_CONTACT_ACTIONS = ['ses:GetContact', 'ses:CreateContact', 'ses:UpdateContact', 'ses:DeleteContact'];

/**
 * The SES contact list (one per account and region) with one topic per product, unsubscribed by
 * default (`OPT_OUT`). SES manages unsubscribes: each mail's unsubscribe link (`ListManagementOptions`)
 * subscribes or unsubscribes the contact from the topic, and the unsubscribe arrives as a
 * `SUBSCRIPTION` event.
 */
export class MailContactList extends Construct {
  readonly contactList: ses.CfnContactList;
  readonly contactListName: string;
  readonly topics: readonly MailTopic[];

  constructor(scope: Construct, id: string, props: MailContactListProps) {
    super(scope, id);
    const text = messages(this);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(props.contactListName)) throw new Error(text.listName(this.node.path, props.contactListName));
    if (props.topics.length === 0) throw new Error(text.noTopics(this.node.path));
    const seen = new Set<string>();
    for (const topic of props.topics) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(topic.name)) throw new Error(text.topicName(this.node.path, topic.name));
      if (seen.has(topic.name)) throw new Error(text.duplicateTopic(this.node.path, topic.name));
      seen.add(topic.name);
    }
    this.topics = [...props.topics];
    this.contactListName = props.contactListName;
    this.contactList = new ses.CfnContactList(this, 'Resource', {
      contactListName: props.contactListName,
      description: props.description,
      topics: this.topics.map((topic) => ({
        topicName: topic.name,
        displayName: topic.displayName,
        description: topic.description,
        defaultSubscriptionStatus: topic.defaultSubscription ?? 'OPT_OUT',
      })),
    });
    this.contactList.applyRemovalPolicy(props.removalPolicy ?? RemovalPolicy.RETAIN);
  }

  get contactListArn(): string {
    return Stack.of(this).formatArn({ service: 'ses', resource: 'contact-list', resourceName: this.contactListName });
  }

  /** Permission to manage the list's contacts: look up, create, change their topics and delete. */
  grantManageContacts(grantee: iam.IGrantable): iam.Grant {
    return iam.Grant.addToPrincipal({ grantee, actions: MANAGE_CONTACT_ACTIONS, resourceArns: [this.contactListArn] });
  }
}

export interface MailIdentityProps {
  /** Domain mail is sent from, for example `example.com`. */
  readonly domain: string;
  /** The domain's zone in this account, or in another with {@link CrossAccountZone}. */
  readonly zone: route53.IHostedZone | CrossAccountZone;
  /** *MAIL FROM* subdomain (the message envelope). Default: `mail`. */
  readonly mailFromSubdomain?: string;
  /** DMARC record. Default: `p=quarantine`. With `false`, it is not created (for example, if the domain already has one). */
  readonly dmarc?: DmarcOptions | false;
  /** Configuration set that sends deliveries, bounces, complaints and unsubscribes to a queue or the `default` bus. */
  readonly feedback?: MailFeedbackOptions;
  /** An existing configuration set, instead of `feedback`. */
  readonly configurationSet?: ses.IConfigurationSet;
  /** The contact list, if this identity has it. With several identities in the account, use a separate {@link MailContactList}. */
  readonly contactList?: MailContactListProps | MailContactList;
}

interface MailRecord {
  readonly name: string;
  readonly type: 'CNAME' | 'MX' | 'TXT';
  readonly value: string;
}

/**
 * An SES domain identity with DKIM, *MAIL FROM* and the DMARC record. The records are created in a
 * Route 53 zone of this account or another (with a role of that account that can only touch them).
 * With `feedback`, a configuration set with bounce and complaint suppression sends deliveries,
 * bounces, complaints and unsubscribes to a queue or the `default` bus; with `contactList`, the
 * contact list with one topic per product.
 *
 * ```ts
 * const mail = new MailIdentity(core, 'Mail', {
 *   domain: 'example.com',
 *   zone,
 *   feedback: { bus: EventBus.fromEventBusName(core, 'Default', 'default') },
 *   contactList: { contactListName: 'example', topics: [{ name: 'acme', displayName: 'Acme' }] },
 * });
 * mail.notifyFeedback(notifications); // the rule, in the queue's stack
 * mail.grantSendEmail(sender);
 * mail.grantManageContacts(sender);
 * ```
 */
export class MailIdentity extends Construct {
  readonly identity: ses.EmailIdentity;
  readonly configurationSet?: ses.IConfigurationSet;
  readonly domain: string;
  readonly mailFromDomain: string;
  /** The SNS topic of the sending events, if they go to a queue. */
  readonly feedbackTopic?: sns.Topic;
  /** The bus of the sending events, if they go to EventBridge. */
  readonly feedbackBus?: events.IEventBus;
  readonly contactList?: MailContactList;

  constructor(scope: Construct, id: string, props: MailIdentityProps) {
    super(scope, id);
    const domain = props.domain.replace(/\.$/, '').toLowerCase();
    this.domain = domain;
    this.mailFromDomain = `${props.mailFromSubdomain ?? 'mail'}.${domain}`;

    const text = messages(this);
    if (props.feedback !== undefined && props.configurationSet !== undefined) throw new Error(text.feedbackOrSet(this.node.path));
    if (props.feedback !== undefined) {
      const { queue, bus } = props.feedback;
      if ((queue === undefined) === (bus === undefined)) throw new Error(text.queueOrBus(this.node.path));
      const configurationSet = new ses.ConfigurationSet(this, 'ConfigurationSet', {
        reputationMetrics: true,
        suppressionReasons: ses.SuppressionReasons.BOUNCES_AND_COMPLAINTS,
      });
      const sendingEvents = props.feedback.events ?? DEFAULT_MAIL_EVENTS;
      if (sendingEvents.length === 0) throw new Error(text.noEvents(this.node.path));
      let destination: ses.EventDestination;
      if (queue !== undefined) {
        this.feedbackTopic = new sns.Topic(this, 'FeedbackTopic', { displayName: `Sending events of ${domain}`, enforceSSL: true });
        this.feedbackTopic.addSubscription(new subscriptions.SqsSubscription(queue, { rawMessageDelivery: true }));
        destination = ses.EventDestination.snsTopic(this.feedbackTopic);
      } else {
        this.feedbackBus = bus!;
        destination = ses.EventDestination.eventBus(bus!);
      }
      configurationSet.addEventDestination('Feedback', { destination, events: [...sendingEvents] });
      this.configurationSet = configurationSet;
    } else {
      this.configurationSet = props.configurationSet;
    }

    if (props.contactList !== undefined) {
      this.contactList = props.contactList instanceof MailContactList ? props.contactList : new MailContactList(this, 'ContactList', props.contactList);
    }

    this.identity = new ses.EmailIdentity(this, 'Identity', {
      identity: ses.Identity.domain(domain),
      mailFromDomain: this.mailFromDomain,
      configurationSet: this.configurationSet,
    });

    const region = Stack.of(this).region;
    const records: MailRecord[] = [
      { name: this.identity.dkimDnsTokenName1, type: 'CNAME', value: this.identity.dkimDnsTokenValue1 },
      { name: this.identity.dkimDnsTokenName2, type: 'CNAME', value: this.identity.dkimDnsTokenValue2 },
      { name: this.identity.dkimDnsTokenName3, type: 'CNAME', value: this.identity.dkimDnsTokenValue3 },
      { name: this.mailFromDomain, type: 'MX', value: `10 feedback-smtp.${region}.amazonses.com` },
      { name: this.mailFromDomain, type: 'TXT', value: '"v=spf1 include:amazonses.com ~all"' },
    ];
    if (props.dmarc !== false) {
      const dmarc = props.dmarc ?? {};
      const report = dmarc.reportEmail === undefined ? '' : `; rua=mailto:${dmarc.reportEmail}`;
      records.push({ name: `_dmarc.${domain}`, type: 'TXT', value: `"v=DMARC1; p=${dmarc.policy ?? 'quarantine'}${report}"` });
    }

    if (isCrossAccount(props.zone)) {
      this.createRecordsWithRole(props.zone, records);
    } else {
      this.createRecords(props.zone, records);
    }
  }

  get identityArn(): string {
    return this.identity.emailIdentityArn;
  }

  /**
   * Permission to send mail from the domain, with its configuration set and, if it has one, with its
   * contact list (the unsubscribe link of `ListManagementOptions`).
   */
  grantSendEmail(grantee: iam.IGrantable): iam.Grant {
    const stack = Stack.of(this);
    const resources = [this.identity.emailIdentityArn];
    if (this.configurationSet !== undefined) {
      resources.push(stack.formatArn({ service: 'ses', resource: 'configuration-set', resourceName: this.configurationSet.configurationSetName }));
    }
    if (this.contactList !== undefined) resources.push(this.contactList.contactListArn);
    return iam.Grant.addToPrincipal({ grantee, actions: ['ses:SendEmail', 'ses:SendRawEmail'], resourceArns: resources });
  }

  /** Permission to manage its list's contacts (`GetContact`, `CreateContact`, `UpdateContact` and `DeleteContact`). */
  grantManageContacts(grantee: iam.IGrantable): iam.Grant {
    if (this.contactList === undefined) throw new Error(messages(this).noContactList(this.node.path));
    return this.contactList.grantManageContacts(grantee);
  }

  /**
   * Brings the sending events from the `default` bus to a service's queue (for example, the one for
   * the SES notifications of a notification service). The rule is created in the queue's stack and
   * filters by the identity's configuration set. The message is the EventBridge event: the SES one is
   * in `detail` (`eventType`, `mail` and `bounce`, `complaint`, `delivery` or `subscription`).
   */
  notifyFeedback(queue: sqs.IQueue | QueueConsumer, options: FeedbackRuleOptions = {}): events.Rule {
    if (this.feedbackBus === undefined || this.configurationSet === undefined) throw new Error(messages(this).notOnBus(this.node.path));
    const scope: Construct = queue;
    const base = `MailFeedback${Names.uniqueId(this)}`;
    let id = base;
    for (let index = 2; scope.node.tryFindChild(id) !== undefined; index++) id = `${base}${index}`;
    return new events.Rule(scope, id, {
      description: `Sending events of ${this.domain}`,
      eventPattern: {
        source: ['aws.ses'],
        detail: { mail: { tags: { 'ses:configuration-set': [this.configurationSet.configurationSetName] } } },
      },
      targets: [new targets.SqsQueue(queue instanceof QueueConsumer ? queue.queue : queue, { deadLetterQueue: options.deadLetterQueue })],
    });
  }

  private createRecords(zone: route53.IHostedZone, records: MailRecord[]): void {
    const ttl = Duration.hours(1);
    records.forEach((record, index) => {
      const id = `Record${index}`;
      if (record.type === 'CNAME') {
        new route53.CnameRecord(this, id, { zone, recordName: record.name, domainName: record.value, ttl });
      } else if (record.type === 'MX') {
        const [priority, host] = record.value.split(' ');
        new route53.MxRecord(this, id, { zone, recordName: record.name, values: [{ priority: Number(priority), hostName: host! }], ttl });
      } else {
        new route53.TxtRecord(this, id, { zone, recordName: record.name, values: [record.value.replace(/^"|"$/g, '')], ttl });
      }
    });
  }

  private createRecordsWithRole(zone: CrossAccountZone, records: MailRecord[]): void {
    const changes = (action: 'UPSERT' | 'DELETE') => ({
      HostedZoneId: zone.hostedZoneId,
      ChangeBatch: {
        Comment: `Mail records of ${this.mailFromDomain}`,
        Changes: records.map((record) => ({
          Action: action,
          ResourceRecordSet: { Name: record.name, Type: record.type, TTL: 3600, ResourceRecords: [{ Value: record.value }] },
        })),
      },
    });
    const call = (action: 'UPSERT' | 'DELETE'): cr.AwsSdkCall => ({
      service: 'Route53',
      action: 'changeResourceRecordSets',
      parameters: changes(action),
      assumedRoleArn: zone.roleArn,
      physicalResourceId: cr.PhysicalResourceId.of(`${zone.hostedZoneId}-${this.mailFromDomain}`),
    });
    new cr.AwsCustomResource(this, 'Records', {
      resourceType: 'Custom::MailDnsRecords',
      onCreate: call('UPSERT'),
      onUpdate: call('UPSERT'),
      onDelete: { ...call('DELETE'), ignoreErrorCodesMatching: 'InvalidChangeBatch' },
      policy: cr.AwsCustomResourcePolicy.fromStatements([new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: [zone.roleArn] })]),
      installLatestAwsSdk: false,
    });
  }
}

export interface MailDnsRoleProps {
  /** The domain's zone, in this stack's account. */
  readonly hostedZone: route53.IHostedZone;
  /** The account that sends the mail and creates the records. */
  readonly trustedAccount: string;
  /** Domains whose mail records it can touch. Default: the zone's. */
  readonly domains?: readonly string[];
  /** *MAIL FROM* subdomain. Default: `mail`. */
  readonly mailFromSubdomain?: string;
  readonly roleName?: string;
}

/**
 * A role for the domain's account: lets another account create the mail records (DKIM, *MAIL FROM* and
 * DMARC) in the zone, and nothing else.
 */
export class MailDnsRole extends Construct {
  readonly role: iam.Role;

  constructor(scope: Construct, id: string, props: MailDnsRoleProps) {
    super(scope, id);
    if (!/^\d{12}$/.test(props.trustedAccount)) throw new Error(messages(this).account(this.node.path, props.trustedAccount));
    const domains = (props.domains ?? [props.hostedZone.zoneName]).map((domain) => domain.replace(/\.$/, '').toLowerCase());
    const mailFrom = props.mailFromSubdomain ?? 'mail';
    this.role = new iam.Role(this, 'Role', {
      roleName: props.roleName,
      assumedBy: new iam.AccountPrincipal(props.trustedAccount),
      description: `Mail records of ${domains.join(', ')}`,
    });
    this.role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['route53:ChangeResourceRecordSets'],
        resources: [props.hostedZone.hostedZoneArn],
        conditions: {
          'ForAllValues:StringLike': {
            'route53:ChangeResourceRecordSetsNormalizedRecordNames': domains.flatMap((domain) => [
              `*._domainkey.${domain}`,
              `${mailFrom}.${domain}`,
              `_dmarc.${domain}`,
            ]),
          },
          'ForAllValues:StringEquals': { 'route53:ChangeResourceRecordSetsRecordTypes': ['CNAME', 'MX', 'TXT'] },
        },
      }),
    );
    this.role.addToPolicy(new iam.PolicyStatement({ actions: ['route53:GetChange'], resources: ['arn:aws:route53:::change/*'] }));
  }

  get roleArn(): string {
    return this.role.roleArn;
  }
}

function isCrossAccount(zone: route53.IHostedZone | CrossAccountZone): zone is CrossAccountZone {
  return 'roleArn' in zone;
}
