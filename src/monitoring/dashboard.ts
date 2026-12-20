import { Duration, Stack } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Construct } from 'constructs';
import { ApiService } from '../api/api-service.js';
import type { HttpApi } from '../api/http-api.js';
import type { Outbox } from '../events/outbox.js';
import { NodeFunction } from '../lambda/node-function.js';
import { QueueConsumer } from '../messaging/queue-consumer.js';

export interface ServiceDashboardProps {
  /** Nombre del panel. Por defecto, uno generado. */
  readonly dashboardName?: string;
  /** Título que encabeza el panel, por ejemplo el nombre del servicio. */
  readonly title: string;
  /** Lambdas del servicio: las de sus API, consumidores y tareas. */
  readonly functions?: readonly (NodeFunction | ApiService | lambda.IFunction)[];
  /** El API compartido, para sus peticiones y errores. */
  readonly api?: HttpApi;
  readonly queues?: readonly QueueConsumer[];
  readonly outboxes?: readonly Outbox[];
  /** Periodo de las gráficas. Por defecto, 5 minutos. */
  readonly period?: Duration;
}

/**
 * Panel de un servicio: llamadas, errores y duración de sus Lambdas, peticiones del API, colas y
 * bandeja de salida, con un enlace a sus trazas.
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
    const region = Stack.of(this).region;
    this.dashboard.addWidgets(
      new cloudwatch.TextWidget({
        markdown: [
          `# ${props.title}`,
          `[Trazas](https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#xray:traces/query) · ` +
            `[Mapa de servicios](https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#xray:service-map/map) · ` +
            `[Application Signals](https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#application-signals:services)`,
        ].join('\n\n'),
        width: 24,
        height: 2,
      }),
    );

    if (props.api !== undefined) {
      const api = props.api;
      this.dashboard.addWidgets(
        graph('Peticiones al API', [api.metric('Count', { period, statistic: 'Sum', label: 'Peticiones' })]),
        graph('Errores del API', [
          api.metric('4xx', { period, statistic: 'Sum', label: '4xx' }),
          api.metric('5xx', { period, statistic: 'Sum', label: '5xx' }),
        ]),
        graph('Latencia del API', [
          api.metric('Latency', { period, statistic: 'p50', label: 'p50' }),
          api.metric('Latency', { period, statistic: 'p95', label: 'p95' }),
        ]),
      );
    }

    if (allFunctions.length > 0) {
      this.dashboard.addWidgets(
        graph('Llamadas', allFunctions.map((fn) => fn.metricInvocations({ period, label: label(fn) }))),
        graph('Errores', allFunctions.map((fn) => fn.metricErrors({ period, label: label(fn) }))),
        graph('Duración p95', allFunctions.map((fn) => fn.metricDuration({ period, statistic: 'p95', label: label(fn) }))),
        graph('Peticiones limitadas', allFunctions.map((fn) => fn.metricThrottles({ period, label: label(fn) }))),
      );
    }

    for (const queue of props.queues ?? []) {
      this.dashboard.addWidgets(
        graph(`Cola ${queue.node.id}`, [
          queue.queue.metricApproximateNumberOfMessagesVisible({ period, statistic: 'Maximum', label: 'Pendientes' }),
          queue.deadLetterQueue.metricApproximateNumberOfMessagesVisible({ period, statistic: 'Maximum', label: 'Fallidos' }),
        ]),
        graph(`Antigüedad en ${queue.node.id}`, [queue.queue.metricApproximateAgeOfOldestMessage({ period, statistic: 'Maximum', label: 'Segundos' })]),
      );
    }

    for (const outbox of props.outboxes ?? []) {
      this.dashboard.addWidgets(
        graph(`Bandeja de salida ${outbox.node.id}`, [
          outbox.metricPipe('Invocations', { period, label: 'Lotes' }),
          outbox.metricPipe('ExecutionFailed', { period, label: 'Fallos del Pipe' }),
          outbox.publisher.metricFailed({ period, label: 'Fallos al publicar' }),
          outbox.deadLetterQueue.metricApproximateNumberOfMessagesVisible({ period, statistic: 'Maximum', label: 'Fallidos' }),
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
