import { Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import type { IConstruct } from 'constructs';
import { describe, expect, it } from 'vitest';
import { exampleApp } from './example-app.js';

/**
 * Lo que las reglas de AWS Solutions (cdk-nag) señalan y la librería hace a propósito, con su motivo.
 * Cada excepción va en el constructo que la causa, para que la misma regla en otro sitio sí falle.
 */
const ACKNOWLEDGED: readonly { readonly path: RegExp; readonly id: string; readonly reason: string }[] = [
  { path: /^Core\/(Exports|AccountSite|Trail)\/Bucket$/, id: 'AwsSolutions-S1', reason: 'Los registros de acceso de S3 necesitan un bucket de registros del proyecto; CloudTrail ya registra la administración.' },
  { path: /^Core\/People\/UserPool$/, id: 'AwsSolutions-COG1', reason: '12 caracteres con mayúsculas, minúsculas y números, sin símbolos obligatorios: NIST SP 800-63B desaconseja las reglas de composición.' },
  { path: /^Core\/People\/UserPool$/, id: 'AwsSolutions-COG2', reason: 'En la variante de personas el segundo factor es opcional; en la de administradores, obligatorio.' },
  { path: /^Core\/People\/UserPool$/, id: 'AwsSolutions-COG8', reason: 'Plan Essentials: la protección contra amenazas del plan Plus la decide cada proyecto.' },
  { path: /\/(Handler|Consumer|Publisher)\/Role$/, id: 'AwsSolutions-IAM5[Resource::*]', reason: 'X-Ray (xray:PutTraceSegments) y la entrega de registros de Step Functions solo admiten Resource *.' },
  { path: /^Permisos\/Events\/Consumer\/Role$/, id: 'AwsSolutions-IAM5[Resource::<ExportsBucket54D5CE64.Arn>/exports/*/permisos.json]', reason: 'Cada servicio escribe solo su fichero de cada exportación.' },
  { path: /^Permisos\/Api\/Route/, id: 'AwsSolutions-APIG4', reason: 'El servicio comprueba los tokens; ApiService admite un autorizador de API Gateway (authorizer).' },
  { path: /^Permisos\/Outbox\/Publisher$/, id: 'AwsSolutions-SF1', reason: 'La bandeja de salida registra los errores: registrar todo duplicaría cada evento publicado en CloudWatch Logs.' },
  { path: /^Permisos\/Outbox\/DeadLetterQueue$/, id: 'AwsSolutions-SQS3', reason: 'Es la cola de fallidos del Pipe (DeadLetterConfig), que la regla no reconoce.' },
  { path: /^Web\/Account\/Distribution$/, id: 'AwsSolutions-CFR1', reason: 'Las restricciones geográficas las decide cada proyecto.' },
  { path: /^Web\/Account\/Distribution$/, id: 'AwsSolutions-CFR2', reason: 'WAF lo decide cada proyecto (cuesta por distribución).' },
  { path: /^Web\/Account\/Distribution$/, id: 'AwsSolutions-CFR3', reason: 'Los registros de acceso necesitan un bucket del proyecto: StaticSite los activa con logBucket.' },
  { path: /^Web\/Custom::CDKBucketDeployment/, id: 'AwsSolutions-IAM4', reason: 'La Lambda de BucketDeployment es de aws-cdk-lib.' },
  { path: /^Web\/Custom::CDKBucketDeployment/, id: 'AwsSolutions-IAM5', reason: 'La Lambda de BucketDeployment es de aws-cdk-lib.' },
  { path: /^Web\/Custom::CDKBucketDeployment/, id: 'AwsSolutions-L1', reason: 'La Lambda de BucketDeployment es de aws-cdk-lib, que elige su runtime.' },
];

function acknowledge(root: IConstruct): void {
  for (const { path, id, reason } of ACKNOWLEDGED) {
    const constructs = root.node.findAll().filter((construct) => path.test(construct.node.path));
    if (constructs.length === 0) throw new Error(`Ningún constructo en ${path} para ${id}: quita la excepción.`);
    for (const construct of constructs) Validations.of(construct).acknowledge({ id, reason });
  }
}

describe('una aplicación con todos los constructos', () => {
  it('genera los stacks sin referencias circulares: los servicios y las webs apuntan al de estado, y nunca al revés', () => {
    const { app, stacks } = exampleApp();
    const [core, permisos, cuentas, web] = stacks;
    expect(() => app.synth()).not.toThrow();
    for (const stack of [permisos, cuentas, web]) {
      expect(stack?.dependencies).toContain(core);
      expect(core?.dependencies).not.toContain(stack);
    }
  });

  it('cumple las reglas de AWS Solutions de cdk-nag, salvo las excepciones justificadas', () => {
    const { app } = exampleApp();
    acknowledge(app);
    const report = new AwsSolutionsChecks(app).validateScope(app);
    const findings = report.violations.flatMap((violation) =>
      violation.violatingResources.map((resource) => `${violation.ruleName} en ${(resource as { constructPath?: string }).constructPath ?? resource.resourceLogicalId}`),
    );
    expect(findings).toEqual([]);
  });
});
