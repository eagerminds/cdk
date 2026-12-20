// @eager-minds/cdk: constructos de AWS CDK seguros por defecto. Cada uno vale para cualquier proyecto.

// API y servicios: rutas sacadas del contrato OpenAPI
export * from './api/http-api.js';
export * from './api/api-service.js';
export * from './api/openapi.js';
export * from './lambda/node-function.js';

// Datos
export * from './data/table.js';

// Colas
export * from './messaging/queue-consumer.js';

// Eventos: bandeja de salida, suscripciones y reenvío entre cuentas
export * from './events/outbox.js';
export * from './events/subscriptions.js';
export * from './events/forwarding.js';

// Configuración en AppConfig
export * from './config/app-configuration.js';

// Clave de firma
export * from './security/signing-key.js';

// Correo
export * from './mail/mail-identity.js';

// Inicio de sesión
export * from './auth/applications.js';
export * from './auth/login-pool.js';

// Webs estáticas
export * from './web/static-site.js';

// Alarmas y paneles
export * from './monitoring/alarms.js';
export * from './monitoring/dashboard.js';

// Ficheros temporales
export * from './data/temporary-files-bucket.js';

// Registro de llamadas a AWS
export * from './audit/account-trail.js';

// Entornos de prueba que se borran enteros
export * from './lifecycle/disposable.js';

// Idioma de los mensajes
export * from './i18n/language.js';
