import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { CURRENTLY_RECOMMENDED_FLAGS } from 'aws-cdk-lib/cx-api';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { run } from '../src/cli/main.js';
import { initProject } from '../src/cli/init.js';
import { LANGUAGE_CONTEXT } from '../src/i18n/language.js';
import { config as projectConfig } from '../template/project/config/environments.ts';
import type { ProjectConfig } from '../template/project/infra/config.ts';
import { createEnvironment } from '../template/project/infra/environment.ts';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const exampleDirectory = join(import.meta.dirname, '..', 'template', 'example');

// Projects are generated inside the repository so they find their dependencies (node_modules).
const workspace = join(import.meta.dirname, '..', '.cache', 'template-test', `${process.pid}-${Date.now()}`);
mkdirSync(workspace, { recursive: true });
afterAll(() => rmSync(workspace, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());
let count = 0;
const newDirectory = (name = 'shop') => join(workspace, `${count++}`, name);

function filesOf(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    return statSync(path).isDirectory() ? filesOf(path).map((file) => join(entry, file)) : [entry];
  });
}

/** An app that does not bundle the functions (the slow part), with more context if given. */
const newApp = (context: Record<string, unknown> = {}) => new App({ context: { 'aws:cdk:bundling-stacks': [], ...context } });

function synthesize(config: ProjectConfig, environment: string, app = newApp()): { app: Template; base: Template; certificates?: Template } {
  const stage = createEnvironment(app, config, environment);
  const certificates = stage.node.tryFindChild('Certificates') as Stack | undefined;
  return {
    app: Template.fromStack(stage.node.findChild('App') as Stack),
    base: Template.fromStack(stage.node.findChild('Base') as Stack),
    certificates: certificates === undefined ? undefined : Template.fromStack(certificates),
  };
}

const withName = (overrides: Partial<ProjectConfig> = {}): ProjectConfig => ({ ...projectConfig, name: 'shop', ...overrides });

/** The example's website, contract and service, as `init --example` wires them. */
const example: Pick<ProjectConfig, 'web' | 'api'> = {
  web: { directory: join(exampleDirectory, 'web') },
  api: { contract: join(exampleDirectory, 'api/openapi.yaml'), services: { hello: { tags: ['Hello'], entry: join(exampleDirectory, 'services/hello/handler.ts') } } },
};

async function generated(directory: string): Promise<{ config: ProjectConfig; createEnvironment: typeof createEnvironment }> {
  const { config } = (await import(join(directory, 'config/environments.ts'))) as { config: ProjectConfig };
  const infra = (await import(join(directory, 'infra/environment.ts'))) as { createEnvironment: typeof createEnvironment };
  return { config, createEnvironment: infra.createEnvironment };
}

describe('init', () => {
  it('creates the infrastructure-only project with its name, the library version, its hidden files and the recommended feature flags', () => {
    const directory = newDirectory();
    expect(initProject({ directory })).toEqual({ directory, name: 'shop' });

    const files = filesOf(directory);
    expect(files).toEqual(expect.arrayContaining(['.gitignore', '.tool-versions', 'package.json', 'cdk.json', 'config/environments.ts', 'infra/app.ts', 'README.md', 'README.es.md']));
    expect(files.filter((file) => /^(web|api|services)\//.test(file) || file === '_gitignore')).toEqual([]);
    for (const file of files) expect(readFileSync(join(directory, file), 'utf8'), file).not.toMatch(/__[A-Z_]+__/);

    const generatedPackage = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    expect(generatedPackage.name).toBe('shop');
    expect(generatedPackage.dependencies['@eager-minds/cdk']).toBe(`^${pkg.version}`);
    expect(readFileSync(join(directory, 'config/environments.ts'), 'utf8')).toContain("name: 'shop',");
    const cdk = JSON.parse(readFileSync(join(directory, 'cdk.json'), 'utf8'));
    expect(cdk.app).toBe('node infra/app.ts');
    expect(cdk.context).toEqual(CURRENTLY_RECOMMENDED_FLAGS);
  });

  it('with example, adds the website, the contract and the service, wired in the configuration', () => {
    const directory = newDirectory();
    initProject({ directory, example: true });
    expect(filesOf(directory)).toEqual(expect.arrayContaining(['web/index.html', 'api/openapi.yaml', 'services/hello/handler.ts']));
    const configuration = readFileSync(join(directory, 'config/environments.ts'), 'utf8');
    expect(configuration).toContain("web: { directory: 'web' },");
    expect(configuration).toContain("hello: { tags: ['Hello'], entry: 'services/hello/handler.ts' },");
    expect(readFileSync(join(directory, 'services/hello/handler.ts'), 'utf8')).toContain('Hello from the shop API');
  });

  it('the created project generates each environment with the alarms and nothing that stores data in dev', async () => {
    const directory = newDirectory('my-app');
    initProject({ directory });
    const project = await generated(directory);
    expect(Object.keys(project.config.environments)).toEqual(['dev', 'prod']);
    for (const name of Object.keys(project.config.environments)) {
      const stage = project.createEnvironment(newApp(), project.config, name);
      expect(stage.node.children.map((child) => (child as Stack).stackName).sort()).toEqual([`my-app-${name}-app`, `my-app-${name}-base`]);
      const app = Template.fromStack(stage.node.findChild('App') as Stack);
      app.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'ops@example.com' });
      app.resourceCountIs('AWS::CloudFront::Distribution', 0);
      app.resourceCountIs('AWS::ApiGatewayV2::Api', 0);
      expect((stage.node.findChild('Base') as Stack).terminationProtection).toBe(name === 'prod');
    }
  });

  it('the example project generates each environment with the website, the API with its function and the alarms', async () => {
    const directory = newDirectory('my-web');
    initProject({ directory, example: true });
    const project = await generated(directory);
    for (const name of Object.keys(project.config.environments)) {
      const stage = project.createEnvironment(newApp(), project.config, name);
      const template = Template.fromStack(stage.node.findChild('App') as Stack);
      template.resourceCountIs('AWS::CloudFront::Distribution', 1);
      template.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'GET /hello' });
      template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'ops@example.com' });
      const base = stage.node.findChild('Base') as Stack;
      expect(base.terminationProtection).toBe(name === 'prod');
      // dev is deleted entirely; prod keeps the data.
      Template.fromStack(base).hasResource('AWS::S3::Bucket', { DeletionPolicy: name === 'prod' ? 'Retain' : 'Delete' });
      Template.fromStack(base).resourceCountIs('Custom::S3AutoDeleteObjects', name === 'prod' ? 0 : 1);
      const retained = [base, stage.node.findChild('App') as Stack].flatMap((stack) =>
        Object.values(Template.fromStack(stack).toJSON().Resources as Record<string, { DeletionPolicy?: string }>).filter((r) => r.DeletionPolicy === 'Retain'),
      );
      expect(retained.length > 0).toBe(name === 'prod');
    }
  });

  it('in Spanish, sets the language of the project messages in cdk.json', async () => {
    const directory = newDirectory();
    initProject({ directory, language: 'es' });
    const cdk = JSON.parse(readFileSync(join(directory, 'cdk.json'), 'utf8'));
    expect(cdk.context).toEqual({ ...CURRENTLY_RECOMMENDED_FLAGS, [LANGUAGE_CONTEXT]: 'es' });
    const project = await generated(directory);
    expect(() => project.createEnvironment(newApp(cdk.context), project.config, 'staging')).toThrow(/No hay un entorno "staging"/);
  });

  it('rejects a directory with files and a name that is not valid in AWS, in the chosen language', () => {
    const directory = newDirectory('taken');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'notes.txt'), 'hello');
    expect(() => initProject({ directory })).toThrow(/already exists and is not empty/);
    expect(() => initProject({ directory, language: 'es' })).toThrow(/ya existe y no está vacía/);
    expect(() => initProject({ directory: newDirectory('My Project') })).toThrow(/is not a valid project name/);
    expect(() => initProject({ directory: newDirectory(), name: '1shop' })).toThrow(/is not a valid project name/);
    expect(() => initProject({ directory: newDirectory(), name: '1shop', language: 'es' })).toThrow(/no vale como nombre de proyecto/);
  });
});

describe('the eagerminds-cdk command', () => {
  it('creates the project and prints the next steps', () => {
    const lines: string[] = [];
    const directory = newDirectory();
    expect(run(['init', directory, '--name', 'other-shop'], (line) => lines.push(line))).toBe(0);
    expect(lines.join('\n')).toMatch(/Project other-shop created in .*npm install.*point web and api.*npm run deploy:dev/s);
    expect(existsSync(join(directory, 'cdk.json'))).toBe(true);
    expect(existsSync(join(directory, 'web'))).toBe(false);
  });

  it('adds the example with --example', () => {
    const lines: string[] = [];
    const directory = newDirectory();
    expect(run(['init', directory, '--example'], (line) => lines.push(line))).toBe(0);
    expect(existsSync(join(directory, 'web/index.html'))).toBe(true);
    expect(lines.join('\n')).not.toMatch(/point web and api/);
  });

  it.each([['--lang', 'es'], ['--lang=es'], ['-lang', 'es'], ['-lang=es'], ['-es'], ['--es']])('speaks Spanish with %s %s', (...flag) => {
    const lines: string[] = [];
    const directory = newDirectory();
    expect(run(['init', directory, ...flag.filter((part) => part !== undefined)], (line) => lines.push(line))).toBe(0);
    expect(lines.join('\n')).toMatch(/^Proyecto shop creado en /);
    expect(JSON.parse(readFileSync(join(directory, 'cdk.json'), 'utf8')).context[LANGUAGE_CONTEXT]).toBe('es');
  });

  it('takes the language from EAGERMINDS_CDK_LANG, and the argument wins', () => {
    vi.stubEnv('EAGERMINDS_CDK_LANG', 'es_ES.UTF-8');
    const out: string[] = [];
    expect(run(['--help'], (line) => out.push(line))).toBe(0);
    expect(run(['--help', '--lang', 'en'], (line) => out.push(line))).toBe(0);
    expect(out[0]).toMatch(/^Uso: npx @eager-minds\/cdk init <carpeta>/);
    expect(out[1]).toMatch(/^Usage: npx @eager-minds\/cdk init <directory>/);
  });

  it('shows the help and fails with an unknown command, option or language', () => {
    const out: string[] = [];
    const err: string[] = [];
    expect(run([], (line) => out.push(line))).toBe(0);
    expect(run(['--help'], (line) => out.push(line))).toBe(0);
    expect(out.join('\n')).toMatch(/Usage: npx @eager-minds\/cdk init <directory>.*--example.*--lang <en\|es>/s);
    expect(run(['create', 'x'], undefined, (line) => err.push(line))).toBe(1);
    expect(run(['init'], undefined, (line) => err.push(line))).toBe(1);
    expect(run(['init', 'x', '--color'], undefined, (line) => err.push(line))).toBe(1);
    expect(run(['init', newDirectory('Wrong')], undefined, (line) => err.push(line))).toBe(1);
    expect(err.join('\n')).toMatch(/is not a valid project name/);
    expect(run(['init', 'x', '--lang', 'fr'], undefined, (line) => err.push(line))).toBe(1);
    expect(err.at(-1)).toBe('Unknown language "fr": use en or es.');
  });
});

describe('the template infrastructure', () => {
  it('without web or api: the alarms, and nothing in the base stack yet', () => {
    const { app, base, certificates } = synthesize(withName(), 'dev');
    expect(certificates).toBeUndefined();
    app.resourceCountIs('AWS::SNS::Topic', 1);
    app.resourceCountIs('AWS::Lambda::Function', 0);
    expect(Object.keys(base.toJSON().Resources ?? {})).toEqual([]);
  });

  it('without a domain: CloudFront and execute-api, the CSP accepts the region APIs and CORS the website', () => {
    const { app, certificates } = synthesize(withName(example), 'dev');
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

  it('with a domain: the website certificate in us-east-1, aliases for the website and the API, and CSP and CORS with the domains', () => {
    const config = withName({
      ...example,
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

  it('an API with services from other repositories: built code, and one function per service', () => {
    const config = withName({
      api: {
        contract: join(exampleDirectory, 'api/openapi.yaml'),
        services: { 'hello-world': { tags: ['Hello'], code: join(exampleDirectory, 'services/hello'), handler: 'handler.handler' } },
      },
    });
    const { app } = synthesize(config, 'dev');
    app.resourceCountIs('AWS::CloudFront::Distribution', 0);
    app.hasResourceProperties('AWS::Lambda::Function', { Handler: 'handler.handler' });
    expect(Object.keys(app.findResources('AWS::Lambda::Function')).filter((id) => id.startsWith('HelloWorld'))).toHaveLength(1);
    app.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'GET /hello' });
  });

  it('explains what is wrong in an incorrect configuration, before creating anything, in the project language', () => {
    const config = withName({ name: 'My Shop', alarmEmails: ['ops'], environments: { Dev: { account: '123', region: 'ireland' } } });
    expect(() => synthesize(config, 'Dev')).toThrow(
      /config\/environments\.ts:\n- name: "My Shop".*\n- alarmEmails: "ops" does not look like an email address\.\n- environments: the name "Dev".*\n- environments\.Dev\.account: "123".*\n- environments\.Dev\.region: "ireland"/,
    );
    expect(() => synthesize(withName({ alarmEmails: [], environments: {} }), 'dev')).toThrow(/at least one email address\.\n- environments: give at least one environment/);
    expect(() => synthesize(withName({ api: { contract: 'openapi.yaml', services: { a: { tags: [] }, b: { tags: ['B'], entry: 'b.ts', code: 'b' } } } }), 'dev')).toThrow(
      /api\.services\.a: give `entry` or `code`.*\n- api\.services\.a\.tags: give at least one tag\.\n- api\.services\.b: give `entry` or `code`/s,
    );
    expect(() => synthesize(withName(), 'staging')).toThrow(/There is no "staging" environment/);
    expect(() => synthesize(withName({ alarmEmails: ['ops'] }), 'dev', newApp({ [LANGUAGE_CONTEXT]: 'es' }))).toThrow(/Hay que corregir.*"ops" no parece un correo/s);
  });
});
