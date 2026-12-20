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
import { QueueConsumer } from '../messaging/queue-consumer.js';

/** Zona de Route 53 de otra cuenta, a la que se llega con un rol de esa cuenta ({@link MailDnsRole}). */
export interface CrossAccountZone {
  readonly hostedZoneId: string;
  /** ARN del rol que solo puede tocar los registros de correo de la zona. */
  readonly roleArn: string;
}

export interface DmarcOptions {
  /** Qué hacer con el correo que no pasa DMARC. Por defecto, `quarantine`. */
  readonly policy?: 'none' | 'quarantine' | 'reject';
  /** Dirección que recibe los informes agregados (`rua`). */
  readonly reportEmail?: string;
}

/** Eventos de envío que el conjunto de configuración manda por defecto: entregas, rebotes, quejas y bajas de las listas. */
export const DEFAULT_MAIL_EVENTS: readonly ses.EmailSendingEvent[] = [
  ses.EmailSendingEvent.DELIVERY,
  ses.EmailSendingEvent.BOUNCE,
  ses.EmailSendingEvent.COMPLAINT,
  ses.EmailSendingEvent.SUBSCRIPTION,
];

/** Adónde van los eventos de envío (entregas, rebotes, quejas y bajas). */
export interface MailFeedbackOptions {
  /** Una cola: SES publica en un tema de SNS, que entrega en la cola sin envoltorio. */
  readonly queue?: sqs.IQueue;
  /**
   * El bus `default` de EventBridge (SES no admite otro), con {@link MailIdentity.notifyFeedback}
   * para llevarlos a la cola de un servicio.
   */
  readonly bus?: events.IEventBus;
  /** Por defecto, {@link DEFAULT_MAIL_EVENTS}: entregas, rebotes, quejas y bajas de las listas. */
  readonly events?: readonly ses.EmailSendingEvent[];
}

export interface FeedbackRuleOptions {
  /** Cola para los eventos que EventBridge no consigue entregar a la cola. */
  readonly deadLetterQueue?: sqs.IQueue;
}

/** Un tema de la lista de contactos: los contactos se apuntan o se dan de baja de cada uno. */
export interface MailTopic {
  /** Nombre del tema, por ejemplo el producto (`acme`). */
  readonly name: string;
  /** El nombre que ve la persona en la página de bajas. */
  readonly displayName: string;
  readonly description?: string;
  /** Si un contacto nuevo está apuntado. Por defecto, `OPT_OUT`: no lo está hasta que se apunta. */
  readonly defaultSubscription?: 'OPT_IN' | 'OPT_OUT';
}

export interface MailContactListProps {
  /** Nombre de la lista. SES admite una por cuenta y región. */
  readonly contactListName: string;
  readonly description?: string;
  /** Un tema por producto, por ejemplo. */
  readonly topics: readonly MailTopic[];
  /** Por defecto, se conserva: guarda a quién no hay que escribir (las bajas). */
  readonly removalPolicy?: RemovalPolicy;
}

/** Acciones para gestionar los contactos de la lista. */
const MANAGE_CONTACT_ACTIONS = ['ses:GetContact', 'ses:CreateContact', 'ses:UpdateContact', 'ses:DeleteContact'];

/**
 * La lista de contactos de SES (una por cuenta y región) con un tema por producto, sin apuntar por
 * defecto (`OPT_OUT`). SES gestiona las bajas: el enlace de baja de cada correo (`ListManagementOptions`)
 * apunta o da de baja al contacto del tema, y la baja llega como evento `SUBSCRIPTION`.
 */
export class MailContactList extends Construct {
  readonly contactList: ses.CfnContactList;
  readonly contactListName: string;
  readonly topics: readonly MailTopic[];

  constructor(scope: Construct, id: string, props: MailContactListProps) {
    super(scope, id);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(props.contactListName)) {
      throw new Error(`${this.node.path}: el nombre de la lista solo admite letras, números, "_" y "-" (hasta 64): "${props.contactListName}".`);
    }
    if (props.topics.length === 0) throw new Error(`${this.node.path}: la lista necesita al menos un tema.`);
    const seen = new Set<string>();
    for (const topic of props.topics) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(topic.name)) throw new Error(`${this.node.path}: el tema "${topic.name}" solo admite letras, números, "_" y "-" (hasta 64).`);
      if (seen.has(topic.name)) throw new Error(`${this.node.path}: el tema "${topic.name}" está repetido.`);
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

  /** Permiso para gestionar los contactos de la lista: consultar, crear, cambiar sus temas y borrar. */
  grantManageContacts(grantee: iam.IGrantable): iam.Grant {
    return iam.Grant.addToPrincipal({ grantee, actions: MANAGE_CONTACT_ACTIONS, resourceArns: [this.contactListArn] });
  }
}

export interface MailIdentityProps {
  /** Dominio desde el que se envía, por ejemplo `example.com`. */
  readonly domain: string;
  /** Zona del dominio en esta cuenta, o en otra con {@link CrossAccountZone}. */
  readonly zone: route53.IHostedZone | CrossAccountZone;
  /** Subdominio del *MAIL FROM* (sobre del mensaje). Por defecto, `mail`. */
  readonly mailFromSubdomain?: string;
  /** Registro DMARC. Por defecto, `p=quarantine`. Con `false`, no se crea (por ejemplo, si el dominio ya tiene uno). */
  readonly dmarc?: DmarcOptions | false;
  /** Conjunto de configuración que envía entregas, rebotes, quejas y bajas a una cola o al bus `default`. */
  readonly feedback?: MailFeedbackOptions;
  /** Conjunto de configuración ya creado, en lugar de `feedback`. */
  readonly configurationSet?: ses.IConfigurationSet;
  /** La lista de contactos, si la tiene esta identidad. Con varias identidades en la cuenta, usa {@link MailContactList} aparte. */
  readonly contactList?: MailContactListProps | MailContactList;
}

interface MailRecord {
  readonly name: string;
  readonly type: 'CNAME' | 'MX' | 'TXT';
  readonly value: string;
}

/**
 * Identidad de dominio de SES con DKIM, *MAIL FROM* y el registro DMARC. Los registros se crean en una
 * zona de Route 53 de esta cuenta o de otra (con un rol de esa cuenta que solo puede tocarlos). Con
 * `feedback`, un conjunto de configuración con supresión de rebotes y quejas envía las entregas, los
 * rebotes, las quejas y las bajas a una cola o al bus `default`; con `contactList`, la lista de
 * contactos con un tema por producto.
 *
 * ```ts
 * const mail = new MailIdentity(core, 'Mail', {
 *   domain: 'example.com',
 *   zone,
 *   feedback: { bus: EventBus.fromEventBusName(core, 'Default', 'default') },
 *   contactList: { contactListName: 'example', topics: [{ name: 'acme', displayName: 'Acme' }] },
 * });
 * mail.notifyFeedback(notifications); // la regla, en el stack de la cola
 * mail.grantSendEmail(sender);
 * mail.grantManageContacts(sender);
 * ```
 */
export class MailIdentity extends Construct {
  readonly identity: ses.EmailIdentity;
  readonly configurationSet?: ses.IConfigurationSet;
  readonly domain: string;
  readonly mailFromDomain: string;
  /** El tema de SNS de los eventos de envío, si van a una cola. */
  readonly feedbackTopic?: sns.Topic;
  /** El bus de los eventos de envío, si van a EventBridge. */
  readonly feedbackBus?: events.IEventBus;
  readonly contactList?: MailContactList;

  constructor(scope: Construct, id: string, props: MailIdentityProps) {
    super(scope, id);
    const domain = props.domain.replace(/\.$/, '').toLowerCase();
    this.domain = domain;
    this.mailFromDomain = `${props.mailFromSubdomain ?? 'mail'}.${domain}`;

    if (props.feedback !== undefined && props.configurationSet !== undefined) {
      throw new Error(`${this.node.path}: indica \`feedback\` o \`configurationSet\`, no los dos.`);
    }
    if (props.feedback !== undefined) {
      const { queue, bus } = props.feedback;
      if ((queue === undefined) === (bus === undefined)) throw new Error(`${this.node.path}: \`feedback\` necesita \`queue\` o \`bus\`, uno de los dos.`);
      const configurationSet = new ses.ConfigurationSet(this, 'ConfigurationSet', {
        reputationMetrics: true,
        suppressionReasons: ses.SuppressionReasons.BOUNCES_AND_COMPLAINTS,
      });
      const sendingEvents = props.feedback.events ?? DEFAULT_MAIL_EVENTS;
      if (sendingEvents.length === 0) throw new Error(`${this.node.path}: \`feedback.events\` necesita al menos un evento.`);
      let destination: ses.EventDestination;
      if (queue !== undefined) {
        this.feedbackTopic = new sns.Topic(this, 'FeedbackTopic', { displayName: `Eventos de envío de ${domain}`, enforceSSL: true });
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
   * Permiso para enviar correo desde el dominio, con su conjunto de configuración y, si la tiene, con
   * su lista de contactos (el enlace de baja de `ListManagementOptions`).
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

  /** Permiso para gestionar los contactos de su lista (`GetContact`, `CreateContact`, `UpdateContact` y `DeleteContact`). */
  grantManageContacts(grantee: iam.IGrantable): iam.Grant {
    if (this.contactList === undefined) throw new Error(`${this.node.path}: no tiene lista de contactos (\`contactList\`).`);
    return this.contactList.grantManageContacts(grantee);
  }

  /**
   * Lleva los eventos de envío del bus `default` a la cola de un servicio (por ejemplo, la de los
   * avisos de SES del servicio de notificaciones). La regla se crea en el stack de la cola y filtra por el conjunto
   * de configuración de la identidad. El mensaje es el evento de EventBridge: el de SES va en `detail`
   * (`eventType`, `mail` y `bounce`, `complaint`, `delivery` o `subscription`).
   */
  notifyFeedback(queue: sqs.IQueue | QueueConsumer, options: FeedbackRuleOptions = {}): events.Rule {
    if (this.feedbackBus === undefined || this.configurationSet === undefined) {
      throw new Error(`${this.node.path}: los eventos de envío no van a EventBridge; usa \`feedback: { bus }\`.`);
    }
    const scope: Construct = queue;
    const base = `MailFeedback${Names.uniqueId(this)}`;
    let id = base;
    for (let index = 2; scope.node.tryFindChild(id) !== undefined; index++) id = `${base}${index}`;
    return new events.Rule(scope, id, {
      description: `Eventos de envío de ${this.domain}`,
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
        Comment: `Registros de correo de ${this.mailFromDomain}`,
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
  /** La zona del dominio, en la cuenta de este stack. */
  readonly hostedZone: route53.IHostedZone;
  /** Cuenta que envía el correo y crea los registros. */
  readonly trustedAccount: string;
  /** Dominios cuyos registros de correo puede tocar. Por defecto, el de la zona. */
  readonly domains?: readonly string[];
  /** Subdominio del *MAIL FROM*. Por defecto, `mail`. */
  readonly mailFromSubdomain?: string;
  readonly roleName?: string;
}

/**
 * Rol para la cuenta del dominio: deja a otra cuenta crear los registros de correo (DKIM, *MAIL FROM*
 * y DMARC) en la zona, y nada más.
 */
export class MailDnsRole extends Construct {
  readonly role: iam.Role;

  constructor(scope: Construct, id: string, props: MailDnsRoleProps) {
    super(scope, id);
    if (!/^\d{12}$/.test(props.trustedAccount)) throw new Error(`${this.node.path}: la cuenta no es válida: "${props.trustedAccount}".`);
    const domains = (props.domains ?? [props.hostedZone.zoneName]).map((domain) => domain.replace(/\.$/, '').toLowerCase());
    const mailFrom = props.mailFromSubdomain ?? 'mail';
    this.role = new iam.Role(this, 'Role', {
      roleName: props.roleName,
      assumedBy: new iam.AccountPrincipal(props.trustedAccount),
      description: `Registros de correo de ${domains.join(', ')}`,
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
