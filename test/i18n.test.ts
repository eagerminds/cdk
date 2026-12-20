import { App, type Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LANGUAGE_CONTEXT,
  LANGUAGE_ENV,
  QueueConsumer,
  ServiceDashboard,
  Table,
  catalog,
  contentSecurityPolicy,
  languageOf,
  parseLanguage,
  readContract,
  type OpenApiDocument,
} from '../src/index.js';
import { handlerEntry, testStack } from './helpers.js';

/** A test stack whose app asks for the messages in Spanish. */
function spanishStack(): Stack {
  return testStack({ app: new App({ context: { 'aws:cdk:bundling-stacks': [], [LANGUAGE_CONTEXT]: 'es' } }) });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('message language', () => {
  it('reads language codes with a region or an encoding, and ignores unknown ones', () => {
    expect(parseLanguage('es')).toBe('es');
    expect(parseLanguage('ES')).toBe('es');
    expect(parseLanguage('es-ES')).toBe('es');
    expect(parseLanguage('es_ES.UTF-8')).toBe('es');
    expect(parseLanguage('en-GB')).toBe('en');
    expect(parseLanguage('fr')).toBeUndefined();
    expect(parseLanguage(undefined)).toBeUndefined();
  });

  it('takes the language from the context, then the CDK CLI context, then the environment variable, and English by default', () => {
    vi.stubEnv(LANGUAGE_ENV, '');
    expect(languageOf()).toBe('en');
    vi.stubEnv(LANGUAGE_ENV, 'es');
    expect(languageOf()).toBe('es');
    expect(languageOf(new App({ context: { [LANGUAGE_CONTEXT]: 'en' } }))).toBe('en');
    vi.stubEnv('CDK_CONTEXT_JSON', JSON.stringify({ [LANGUAGE_CONTEXT]: 'en' }));
    expect(languageOf()).toBe('en');
  });

  it('a catalog picks the translation of a scope or of a language', () => {
    const greeting = catalog({ en: 'Hello', es: 'Hola' });
    expect(greeting('es')).toBe('Hola');
    expect(greeting('en')).toBe('Hello');
    expect(greeting(new App({ context: { [LANGUAGE_CONTEXT]: 'es' } }))).toBe('Hola');
  });

  it('construct errors follow the language of their scope', () => {
    expect(() => new Table(testStack(), 'Table', { recoveryPeriodInDays: 40 })).toThrow(/goes from 1 to 35/);
    expect(() => new Table(spanishStack(), 'Table', { recoveryPeriodInDays: 40 })).toThrow(/va de 1 a 35/);
  });

  it('helpers without a scope take the language as an argument', () => {
    expect(() => contentSecurityPolicy({ scriptSrc: ['*'] }, 'es')).toThrow(/admite cualquier origen/);
    expect(() => readContract({ swagger: '2.0' } as unknown as OpenApiDocument, 'es')).toThrow(/no es un documento OpenAPI 3/);
  });

  it('alarm descriptions and dashboard titles follow the language, and IAM descriptions stay in English', () => {
    const stack = spanishStack();
    const queue = new QueueConsumer(stack, 'Events', { consumer: { entry: handlerEntry } });
    new ServiceDashboard(stack, 'Dashboard', { title: 'Entitlements', queues: [queue] });
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmDescription: 'Mensajes atascados en Test/Events' });
    expect(JSON.stringify(template.findResources('AWS::CloudWatch::Dashboard'))).toContain('Cola Events');
    template.hasResourceProperties('AWS::IAM::Role', { Description: Match.stringLikeRegexp('^Role of ') });
  });
});
