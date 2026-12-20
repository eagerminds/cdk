import { Duration, Stack } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Construct } from 'constructs';
import { ApiService } from '../api/api-service.js';
import type { HttpApi } from '../api/http-api.js';
import type { Outbox } from '../events/outbox.js';
import { catalog } from '../i18n/language.js';
import { NodeFunction } from '../lambda/node-function.js';
import { QueueConsumer } from '../messaging/queue-consumer.js';

const messages = catalog({
  en: {
    traces: 'Traces',
    serviceMap: 'Service map',
    apiRequests: 'API requests',
    requests: 'Requests',
    apiErrors: 'API errors',
    apiLatency: 'API latency',
    invocations: 'Invocations',
    errors: 'Errors',
    durationP95: 'p95 duration',
    throttles: 'Throttled requests',
    queue: (id: string) => `Queue ${id}`,
    pending: 'Pending',
    failed: 'Failed',
    age: (id: string) => `Age in ${id}`,
    seconds: 'Seconds',
    outbox: (id: string) => `Outbox ${id}`,
    batches: 'Batches',
    pipeFailures: 'Pipe failures',
    publishFailures: 'Publishing failures',
  },
  es: {
    traces: 'Trazas',
    serviceMap: 'Mapa de servicios',
    apiRequests: 'Peticiones al API',
    requests: 'Peticiones',
    apiErrors: 'Errores del API',
    apiLatency: 'Latencia del API',
    invocations: 'Llamadas',
    errors: 'Errores',
    durationP95: 'Duración p95',
    throttles: 'Peticiones limitadas',
    queue: (id: string) => `Cola ${id}`,
    pending: 'Pendientes',
    failed: 'Fallidos',
    age: (id: string) => `Antigüedad en ${id}`,
    seconds: 'Segundos',
    outbox: (id: string) => `Bandeja de salida ${id}`,
    batches: 'Lotes',
    pipeFailures: 'Fallos del Pipe',
    publishFailures: 'Fallos al publicar',
  },
});

export interface ServiceDashboardProps {
  /** Dashboard name. Default: a generated one. */
  readonly dashboardName?: string;
  /** Title at the top of the dashboard, for example the service's name. */
  readonly title: string;
  /** The service's functions: those of its APIs, consumers and tasks. */
  readonly functions?: readonly (NodeFunction | ApiService | lambda.IFunction)[];
  /** The shared API, for its requests and errors. */
  readonly api?: HttpApi;
  readonly queues?: readonly QueueConsumer[];
  readonly outboxes?: readonly Outbox[];
  /** Period of the graphs. Default: 5 minutes. */
  readonly period?: Duration;
}

/**
 * A service's dashboard: invocations, errors and duration of its functions, API requests, queues and
 * outbox, with a link to its traces. Titles are in the language of the scope.
 */
export class ServiceDashboard extends Construct {
  readonly dashboard: cloudwatch.Dashboard;

  constructor(scope: Construct, id: string, props: ServiceDashboardProps) {
    super(scope, id);
    const period = props.period ?? Duration.minutes(5);
    const functions = (props.functions ?? []).map((fn) =>
      fn instanceof ApiService ? fn.handler.function : fn instanceof NodeFunction ? fn.function : fn,
    );
    const consumers = (props.queues ?? []).map((queue) => queue.consumer.function);
    const allFunctions = [...functions, ...consumers];

    this.dashboard = new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: props.dashboardName,
      defaultInterval: Duration.hours(3),
    });
    const text = messages(this);
    const region = Stack.of(this).region;
    this.dashboard.addWidgets(
      new cloudwatch.TextWidget({
        markdown: [
          `# ${props.title}`,
          `[${text.traces}](https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#xray:traces/query) · ` +
            `[${text.serviceMap}](https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#xray:service-map/map) · ` +
            `[Application Signals](https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#application-signals:services)`,
        ].join('\n\n'),
        width: 24,
        height: 2,
      }),
    );

    if (props.api !== undefined) {
      const api = props.api;
      this.dashboard.addWidgets(
        graph(text.apiRequests, [api.metric('Count', { period, statistic: 'Sum', label: text.requests })]),
        graph(text.apiErrors, [
          api.metric('4xx', { period, statistic: 'Sum', label: '4xx' }),
          api.metric('5xx', { period, statistic: 'Sum', label: '5xx' }),
        ]),
        graph(text.apiLatency, [
          api.metric('Latency', { period, statistic: 'p50', label: 'p50' }),
          api.metric('Latency', { period, statistic: 'p95', label: 'p95' }),
        ]),
      );
    }

    if (allFunctions.length > 0) {
      this.dashboard.addWidgets(
        graph(text.invocations, allFunctions.map((fn) => fn.metricInvocations({ period, label: label(fn) }))),
        graph(text.errors, allFunctions.map((fn) => fn.metricErrors({ period, label: label(fn) }))),
        graph(text.durationP95, allFunctions.map((fn) => fn.metricDuration({ period, statistic: 'p95', label: label(fn) }))),
        graph(text.throttles, allFunctions.map((fn) => fn.metricThrottles({ period, label: label(fn) }))),
      );
    }

    for (const queue of props.queues ?? []) {
      this.dashboard.addWidgets(
        graph(text.queue(queue.node.id), [
          queue.queue.metricApproximateNumberOfMessagesVisible({ period, statistic: 'Maximum', label: text.pending }),
          queue.deadLetterQueue.metricApproximateNumberOfMessagesVisible({ period, statistic: 'Maximum', label: text.failed }),
        ]),
        graph(text.age(queue.node.id), [queue.queue.metricApproximateAgeOfOldestMessage({ period, statistic: 'Maximum', label: text.seconds })]),
      );
    }

    for (const outbox of props.outboxes ?? []) {
      this.dashboard.addWidgets(
        graph(text.outbox(outbox.node.id), [
          outbox.metricPipe('Invocations', { period, label: text.batches }),
          outbox.metricPipe('ExecutionFailed', { period, label: text.pipeFailures }),
          outbox.publisher.metricFailed({ period, label: text.publishFailures }),
          outbox.deadLetterQueue.metricApproximateNumberOfMessagesVisible({ period, statistic: 'Maximum', label: text.failed }),
        ]),
      );
    }
  }
}

function graph(title: string, metrics: cloudwatch.IMetric[]): cloudwatch.GraphWidget {
  return new cloudwatch.GraphWidget({ title, left: metrics, width: 8, height: 6 });
}

function label(fn: lambda.IFunction): string {
  return fn.node.scope?.node.id ?? fn.node.id;
}
