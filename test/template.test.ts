import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { CURRENTLY_RECOMMENDED_FLAGS } from 'aws-cdk-lib/cx-api';
import { afterAll, describe, expect, it } from 'vitest';
import { run } from '../src/cli/main.js';
import { initProject } from '../src/cli/init.js';
import { config as templateConfig } from '../template/config/environments.ts';
import type { ProjectConfig } from '../template/infra/config.ts';
import { createEnvironment } from '../template/infra/environment.ts';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

// Los proyectos se generan dentro del repositorio para que encuentren sus dependencias (node_modules).
const workspace = join(import.meta.dirname, '..', '.cache', 'template-test', `${process.pid}-${Date.now()}`);
mkdirSync(workspace, { recursive: true });
afterAll(() => rmSync(workspace, { recursive: true, force: true }));
let count = 0;
const newDirectory = (name = 'tienda') => join(workspace, `${count++}`, name);

function filesOf(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    return statSync(path).isDirectory() ? filesOf(path).map((file) => join(entry, file)) : [entry];
  });
}

function synthesize(config: ProjectConfig, environment: string): { app: Template; certificates?: Template } {
  const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stage = createEnvironment(app, config, environment);
  const certificates = stage.node.tryFindChild('Certificates') as Stack | undefined;
  return {
    app: Template.fromStack(stage.node.findChild('App') as Stack),
    certificates: certificates === undefined ? undefined : Template.fromStack(certificates),
  };
}

const withName = (overrides: Partial<ProjectConfig> = {}): ProjectConfig => ({ ...templateConfig, name: 'tienda', ...overrides });

describe('init', () => {
  it('crea el proyecto con su nombre, la versión de la librería, sus ficheros ocultos y los feature flags recomendados', () => {
    const directory = newDirectory();
    expect(initProject({ directory })).toEqual({ directory, name: 'tienda' });

    const files = filesOf(directory);
    expect(files).toEqual(expect.arrayContaining(['.gitignore', '.tool-versions', 'package.json', 'cdk.json', 'config/environments.ts', 'infra/app.ts', 'web/index.html', 'README.md']));
    expect(files).not.toContain('_gitignore');
    for (const file of files) expect(readFileSync(join(directory, file), 'utf8'), file).not.toMatch(/__[A-Z_]+__/);

    const generated = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    expect(generated.name).toBe('tienda');
    expect(generated.dependencies['@eager-minds/cdk']).toBe(`^${pkg.version}`);
    expect(readFileSync(join(directory, 'config/environments.ts'), 'utf8')).toContain("name: 'tienda',");
    const cdk = JSON.parse(readFileSync(join(directory, 'cdk.json'), 'utf8'));
    expect(cdk.app).toBe('node infra/app.ts');
    expect(cdk.context).toEqual(CURRENTLY_RECOMMENDED_FLAGS);
  });

  it('el proyecto creado genera cada entorno con la web, el API con su función y las alarmas', async () => {
    const directory = newDirectory('mi-web');
    initProject({ directory });
    const { config } = (await import(join(directory, 'config/environments.ts'))) as { config: ProjectConfig };
    const infra = (await import(join(directory, 'infra/environment.ts'))) as { createEnvironment: typeof createEnvironment };
    expect(Object.keys(config.environments)).toEqual(['dev', 'prod']);
    for (const name of Object.keys(config.environments)) {
      const app = new App({ context: { 'aws:cdk:bundling-stacks': [] } });
      const stage = infra.createEnvironment(app, config, name);
      expect(stage.node.children.map((child) => (child as Stack).stackName).sort()).toEqual([`mi-web-${name}-app`, `mi-web-${name}-base`]);
      const template = Template.fromStack(stage.node.findChild('App') as Stack);
      template.resourceCountIs('AWS::CloudFront::Distribution', 1);
      template.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'GET /hello' });
      template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'ops@example.com' });
      const base = stage.node.findChild('Base') as Stack;
      expect(base.terminationProtection).toBe(name === 'prod');
      // dev se borra entero; prod conserva los datos.
      Template.fromStack(base).hasResource('AWS::S3::Bucket', { DeletionPolicy: name === 'prod' ? 'Retain' : 'Delete' });
      Template.fromStack(base).resourceCountIs('Custom::S3AutoDeleteObjects', name === 'prod' ? 0 : 1);
      const retained = [base, stage.node.findChild('App') as Stack].flatMap((stack) =>
        Object.values(Template.fromStack(stack).toJSON().Resources as Record<string, { DeletionPolicy?: string }>).filter((r) => r.DeletionPolicy === 'Retain'),
      );
      expect(retained.length > 0).toBe(name === 'prod');
    }
  });

  it('rechaza una carpeta con ficheros y un nombre que no vale para AWS', () => {
    const directory = newDirectory('ocupada');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'notas.txt'), 'hola');
    expect(() => initProject({ directory })).toThrow(/ya existe y no está vacía/);
    expect(() => initProject({ directory: newDirectory('Mi Proyecto') })).toThrow(/no vale como nombre de proyecto/);
    expect(() => initProject({ directory: newDirectory(), name: '1tienda' })).toThrow(/no vale como nombre de proyecto/);
  });
});

describe('el comando eagerminds-cdk', () => {
  it('crea el proyecto y dice los siguientes pasos', () => {
    const lines: string[] = [];
    const directory = newDirectory();
    expect(run(['init', directory, '--name', 'otra-tienda'], (line) => lines.push(line))).toBe(0);
    expect(lines.join('\n')).toMatch(/Proyecto otra-tienda creado en .*npm install.*npm run deploy:dev/s);
    expect(existsSync(join(directory, 'cdk.json'))).toBe(true);
  });

  it('muestra la ayuda y falla con un comando o unas opciones que no conoce', () => {
    const out: string[] = [];
    const err: string[] = [];
    expect(run([], (line) => out.push(line))).toBe(0);
    expect(run(['--help'], (line) => out.push(line))).toBe(0);
    expect(out.join('\n')).toMatch(/Uso: npx @eager-minds\/cdk init <carpeta>/);
    expect(run(['crear', 'x'], undefined, (line) => err.push(line))).toBe(1);
    expect(run(['init'], undefined, (line) => err.push(line))).toBe(1);
    expect(run(['init', 'x', '--color'], undefined, (line) => err.push(line))).toBe(1);
    expect(run(['init', newDirectory('Mal')], undefined, (line) => err.push(line))).toBe(1);
    expect(err.join('\n')).toMatch(/no vale como nombre de proyecto/);
  });
});

describe('la infraestructura de la plantilla', () => {
  it('sin dominio: CloudFront y execute-api, la CSP admite los API de la región y CORS la web', () => {
    const { app, certificates } = synthesize(withName(), 'dev');
    expect(certificates).toBeUndefined();
    app.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: Match.objectLike({
          ContentSecurityPolicy: Match.objectLike({ ContentSecurityPolicy: Match.stringLikeRegexp("connect-src 'self' https://\\*\\.execute-api\\.eu-west-1\\.amazonaws\\.com;") }),
        }),
      }),
    });
    app.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      CorsConfiguration: Match.objectLike({ AllowOrigins: [{ 'Fn::Join': ['', ['https://', { 'Fn::GetAtt': [Match.stringLikeRegexp('^WebDistribution'), 'DomainName'] }]] }] }),
    });
  });

  it('con dominio: certificado de la web en us-east-1, alias de la web y del API, y CSP y CORS con los dominios', () => {
    const config = withName({
      environments: {
        prod: {
          account: '222222222222',
          region: 'eu-west-1',
          protect: true,
          domain: { hostedZoneId: 'Z0123456789ABCDEFGHIJ', hostedZoneName: 'example.com', web: 'www.example.com', api: 'api.example.com' },
        },
      },
    });
    const { app, certificates } = synthesize(config, 'prod');
    certificates?.hasResourceProperties('AWS::CertificateManager::Certificate', { DomainName: 'www.example.com' });
    app.hasResourceProperties('AWS::CloudFront::Distribution', { DistributionConfig: Match.objectLike({ Aliases: ['www.example.com'] }) });
    app.hasResourceProperties('AWS::ApiGatewayV2::DomainName', { DomainName: 'api.example.com' });
    app.hasResourceProperties('AWS::ApiGatewayV2::Api', { CorsConfiguration: Match.objectLike({ AllowOrigins: ['https://www.example.com'] }) });
    app.hasResourceProperties('AWS::Route53::RecordSet', { Name: 'www.example.com.', Type: 'A' });
    app.hasResourceProperties('AWS::Route53::RecordSet', { Name: 'api.example.com.', Type: 'A' });
    app.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: Match.objectLike({ ContentSecurityPolicy: Match.objectLike({ ContentSecurityPolicy: Match.stringLikeRegexp("connect-src 'self' https://api\\.example\\.com;") }) }),
      }),
    });
  });

  it('explica qué falla en una configuración incorrecta, antes de crear nada', () => {
    const config = withName({ name: 'Mi Tienda', alarmEmails: ['ops'], environments: { Dev: { account: '123', region: 'irlanda' } } });
    expect(() => synthesize(config, 'Dev')).toThrow(
      /config\/environments\.ts:\n- name: "Mi Tienda".*\n- alarmEmails: "ops" no parece un correo\.\n- environments: el nombre "Dev".*\n- environments\.Dev\.account: "123".*\n- environments\.Dev\.region: "irlanda"/,
    );
    expect(() => synthesize(withName({ alarmEmails: [], environments: {} }), 'dev')).toThrow(/al menos un correo\.\n- environments: indica al menos un entorno/);
    expect(() => synthesize(withName(), 'staging')).toThrow(/No hay un entorno "staging"/);
  });
});
