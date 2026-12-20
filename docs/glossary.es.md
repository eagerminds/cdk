# Glosario

[English](glossary.md) · Español

Las palabras que aparecen al trabajar con `@eager-minds/cdk`, explicadas sin tecnicismos.

## Las ideas generales

**Infraestructura como código (IaC).** Describir en ficheros lo que una aplicación necesita en la
nube (servidores, bases de datos, dominios, permisos…) en lugar de crearlo a mano en una consola. Una
herramienta lee esos ficheros y crea o actualiza lo que falte. Así cada entorno es igual que los
demás, los cambios se revisan antes de aplicarlos y siempre se sabe qué hay y por qué.

**AWS CDK.** La herramienta de AWS para hacer infraestructura como código con un lenguaje de
programación (aquí, TypeScript). Convierte el código en plantillas de CloudFormation y las despliega.

**CloudFormation.** El servicio de AWS que crea los recursos a partir de una plantilla y que, si
algo falla a medias, deshace los cambios. CDK lo usa por debajo: normalmente no hace falta tocarlo.

**Constructo.** Una pieza de CDK que crea, juntos y bien configurados, los recursos de una necesidad.
`StaticSite`, por ejemplo, crea la distribución de CloudFront, sus cabeceras de seguridad, su
certificado y la subida de la web. Las piezas de `@eager-minds/cdk` son constructos.

**Stack.** Un grupo de recursos que se despliegan juntos. Un proyecto suele tener uno con lo que
guarda datos, que se conserva, y otros con lo que se puede volver a crear (funciones, rutas, la
web).

**Entorno.** Una copia completa de la aplicación: `dev` para probar, `prod` para los usuarios. Lo
habitual es una cuenta de AWS por entorno, para que un error en pruebas no afecte a producción. Un
entorno de prueba es *desechable*: se borra entero, datos incluidos. Uno con datos de verdad se
protege para no perderlos por error.

**Cuenta y región.** La cuenta de AWS (un número de 12 cifras) es donde se crean y se pagan los
recursos. La región es el lugar del mundo donde están, por ejemplo `eu-west-1` (Irlanda).

**Referencia circular.** Cuando el stack A necesita algo del B y el B algo del A: CloudFormation no
sabe cuál crear primero y no despliega ninguno. Las piezas están pensadas para que los stacks que se
pueden volver a crear apunten al de los datos y nunca al revés.

## Los comandos

**Sintetizar (`cdk synth`).** Convertir el código en plantillas, sin conectarse a AWS. Si algo está
mal configurado, falla aquí, con un mensaje que dice qué falta.

**Preparar la cuenta (`cdk bootstrap`).** Crear, una vez por cuenta y región, lo que CDK necesita
para desplegar: un bucket donde subir el código y unos roles.

**Desplegar (`cdk deploy`).** Crear o actualizar en AWS lo que dicen las plantillas.

**Ver los cambios (`cdk diff`).** Comparar lo que hay en AWS con lo que se desplegaría, sin cambiar
nada.

**Borrar (`cdk destroy`).** Borrar de AWS los stacks de un entorno. En uno desechable no queda nada;
en uno protegido, lo que guarda datos se conserva.

## Los servicios de AWS que usan las piezas

**S3.** Almacén de ficheros, organizado en *buckets*. Guarda la web y los ficheros que sube la
aplicación.

**CloudFront.** Red de distribución: sirve la web desde servidores cercanos a cada visitante, con
HTTPS y caché.

**API Gateway.** La puerta de entrada del API: recibe las peticiones HTTP y las pasa a las funciones.

**Lambda.** Ejecuta código sin servidores que mantener: solo cuando llega una petición o un mensaje,
y se paga por uso.

**DynamoDB.** Base de datos sin servidores, para guardar los datos de la aplicación.

**SQS (colas).** Una cola de mensajes: un servicio deja trabajo y otro lo procesa a su ritmo. Si
algo falla, el mensaje se reintenta y, al final, queda aparte (la *DLQ*) para revisarlo.

**EventBridge (eventos).** Un bus por el que los servicios avisan de lo que pasa («pedido creado»)
y otros se suscriben a lo que les interesa, sin conocerse entre ellos.

**Cognito.** Inicio de sesión de personas: registro, contraseñas, Google, Apple, llaves de acceso y
segundo factor.

**SES.** Envío de correo desde un dominio propio. La **lista de contactos** de SES guarda a quién se
le puede escribir y de qué temas: si alguien se da de baja de un tema, SES no le vuelve a enviar
correos de ese tema.

**Route 53.** El DNS de AWS: dice a qué servicio va cada dirección (`www.example.com`).

**ACM (certificados).** Los certificados de HTTPS de los dominios. CloudFront los exige en la región
`us-east-1`, esté donde esté lo demás.

**KMS.** Claves para cifrar y firmar, que nunca salen de AWS.

**CloudWatch y SNS (alarmas).** CloudWatch mide (errores, tiempos de respuesta…) y salta una alarma
cuando algo se pasa de un límite; SNS la envía por correo.

**CloudTrail.** El registro de todo lo que se hace en una cuenta de AWS: quién llamó a qué servicio,
cuándo y desde dónde. Sirve para auditar y para que otros servicios reaccionen a esas llamadas.
`AccountTrail` lo activa en una cuenta que aún no lo tiene; en una organización suele activarlo ya
quien gestiona las cuentas.

**AppConfig.** Configuración que cambia sin desplegar (un catálogo, unas campañas), con marcha atrás
si algo va mal.

## La seguridad de una web

**HTTPS y TLS.** La conexión cifrada entre el navegador y la web. TLS es el protocolo; las piezas
exigen versiones modernas (1.2 o superior).

**CSP (Content Security Policy).** Una cabecera que dice al navegador de qué sitios puede cargar
scripts, imágenes o datos una web. Si alguien consigue inyectar código en la página, el navegador no
lo ejecuta ni deja que envíe datos a otro sitio. Por defecto, `StaticSite` solo admite lo del propio
dominio: cada servicio externo que use la web (el API, un proveedor de pagos…) hay que añadirlo.

**CORS.** Lo contrario visto desde el API: qué webs pueden llamarlo desde el navegador. Si la web
está en `www.example.com` y el API en `api.example.com`, el API tiene que admitir ese origen.

**Origen.** El protocolo y el dominio de una dirección, sin la ruta: `https://api.example.com`.

## Las comprobaciones de la librería

**cdk-nag.** Una herramienta que revisa las plantillas con las buenas prácticas de seguridad de AWS
(por ejemplo, que todo vaya cifrado o que los permisos no sean demasiado amplios). La librería la
pasa a todas sus piezas en sus pruebas; lo que señala y la librería hace a propósito queda
justificado en el código.

***Feature flags* de CDK.** Opciones con las que CDK cambia su comportamiento por defecto en
proyectos nuevos sin romper los antiguos. La plantilla activa las recomendadas, y la librería se
prueba con ellas y sin ellas.
