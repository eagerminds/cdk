import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { Annotations, Duration, RemovalPolicy, Stack, Token } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import { Construct } from 'constructs';

export interface SiteBucketProps {
  readonly bucketName?: string;
  /**
   * CORS para subir directamente con enlaces firmados desde estos orígenes (por ejemplo, el
   * backoffice). Por defecto, sin CORS.
   */
  readonly uploadOrigins?: readonly string[];
  /**
   * Deja a CloudFront listar el bucket, para que un fichero que no existe dé `404` en lugar de `403`.
   * Por defecto, no (en una SPA, la función ya sirve `index.html`).
   */
  readonly allowCloudFrontList?: boolean;
  /** Versiones de los objetos, con las antiguas borradas a los 30 días. Por defecto, activas. */
  readonly versioned?: boolean;
  /** Por defecto, se conserva. */
  readonly removalPolicy?: RemovalPolicy;
}

/**
 * Bucket privado para una web o para ficheros: sin acceso público, cifrado, solo TLS. Va en el stack
 * con estado; deja leer a las distribuciones de CloudFront de la cuenta (Origin Access Control) sin
 * apuntar a ninguna, para que {@link StaticSite} pueda ir en un stack aparte.
 */
export class SiteBucket extends Construct {
  readonly bucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: SiteBucketProps = {}) {
    super(scope, id);
    const versioned = props.versioned ?? true;
    const uploadOrigins = props.uploadOrigins ?? [];
    if (uploadOrigins.includes('*')) throw new Error(`${this.node.path}: CORS con "*" no se admite; da los orígenes uno a uno.`);

    this.bucket = new s3.Bucket(this, 'Bucket', {
      bucketName: props.bucketName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      minimumTLSVersion: 1.2,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      versioned,
      lifecycleRules: versioned ? [{ noncurrentVersionExpiration: Duration.days(30), abortIncompleteMultipartUploadAfter: Duration.days(7) }] : undefined,
      cors:
        uploadOrigins.length === 0
          ? undefined
          : [
              {
                allowedOrigins: [...uploadOrigins],
                allowedMethods: [s3.HttpMethods.PUT, s3.HttpMethods.POST, s3.HttpMethods.GET, s3.HttpMethods.HEAD],
                allowedHeaders: ['*'],
                exposedHeaders: ['ETag'],
                maxAge: 3600,
              },
            ],
      removalPolicy: props.removalPolicy ?? RemovalPolicy.RETAIN,
    });

    const stack = Stack.of(this);
    const fromAccountDistributions = {
      StringEquals: { 'AWS:SourceAccount': stack.account },
      ArnLike: { 'AWS:SourceArn': `arn:${stack.partition}:cloudfront::${stack.account}:distribution/*` },
    };
    const cloudFront = new iam.ServicePrincipal('cloudfront.amazonaws.com');
    this.bucket.addToResourcePolicy(
      new iam.PolicyStatement({ principals: [cloudFront], actions: ['s3:GetObject'], resources: [this.bucket.arnForObjects('*')], conditions: fromAccountDistributions }),
    );
    if (props.allowCloudFrontList === true) {
      this.bucket.addToResourcePolicy(
        new iam.PolicyStatement({ principals: [cloudFront], actions: ['s3:ListBucket'], resources: [this.bucket.bucketArn], conditions: fromAccountDistributions }),
      );
    }
  }

  get bucketName(): string {
    return this.bucket.bucketName;
  }

  /**
   * El origen de las subidas con enlaces firmados (`https://<bucket>.s3.<región>.amazonaws.com`), para
   * el `connect-src` de la CSP de la web que sube.
   */
  get uploadOrigin(): string {
    return `https://${this.bucket.bucketRegionalDomainName}`;
  }

  /**
   * Permiso para subir y consultar en un prefijo (por ejemplo, `ads/`). Consultar incluye
   * `s3:ListBucket` en ese prefijo: sin él, S3 responde `403` en lugar de `404` a un fichero que no
   * existe.
   */
  grantUpload(grantee: iam.IGrantable, prefix: string): void {
    const clean = prefix.replace(/^\/+/, '');
    if (clean.length === 0) throw new Error(`${this.node.path}: indica un prefijo (por ejemplo, "ads/").`);
    const pattern = clean.endsWith('/') ? `${clean}*` : `${clean}/*`;
    grantee.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({ actions: ['s3:PutObject', 's3:GetObject'], resources: [this.bucket.arnForObjects(pattern)] }),
    );
    grantee.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({ actions: ['s3:ListBucket'], resources: [this.bucket.bucketArn], conditions: { StringLike: { 's3:prefix': [pattern, clean] } } }),
    );
  }

  /** Permiso para publicar la web: subir, borrar y listar todo el bucket (para el despliegue desde CI). */
  grantDeploy(grantee: iam.IGrantable): iam.Grant {
    return this.bucket.grantReadWrite(grantee);
  }
}

/** Orígenes que la CSP admite en cada directiva, además del propio (`'self'`). */
export interface ContentSecurityPolicyOrigins {
  /**
   * Adonde llama la web: el API, el dominio del inicio de sesión, `https://cognito-idp.<región>.amazonaws.com`
   * (las llamadas con el token de la persona), la subida a S3 ({@link SiteBucket.uploadOrigin})…
   */
  readonly connectSrc?: readonly string[];
  /** De donde carga imágenes, además de `data:`: por ejemplo, el dominio de las imágenes. */
  readonly imgSrc?: readonly string[];
  /** Scripts de terceros, por ejemplo Paddle.js. */
  readonly scriptSrc?: readonly string[];
  /** Ventanas incrustadas, por ejemplo la de pago de Paddle. Sin orígenes, solo las propias. */
  readonly frameSrc?: readonly string[];
  readonly styleSrc?: readonly string[];
  readonly fontSrc?: readonly string[];
}

/** La web compilada que se sube al bucket al desplegar, con el `config.json` del entorno. */
export interface SiteContentOptions {
  /** Directorio con la web compilada, por ejemplo `apps/account/dist`. */
  readonly directory: string;
  /**
   * Valores del entorno, que se escriben en `configFileName` al desplegar y se sirven sin caché: así la
   * misma compilación vale para todos los entornos. Admiten valores de otros stacks (la raíz del API,
   * la aplicación de Cognito…).
   */
  readonly config?: Readonly<Record<string, unknown>>;
  /** Por defecto, `config.json`. */
  readonly configFileName?: string;
  /**
   * Ficheros con un hash en el nombre: se sirven con caché de un año (`immutable`) y los de versiones
   * anteriores no se borran, para quien aún tiene abierta la anterior. Por defecto, `assets/*` (Vite).
   * El resto (`index.html`, `favicon.ico`…) se revalida en cada visita.
   */
  readonly immutable?: readonly string[];
  /** Borra del bucket los ficheros que ya no están en la compilación (salvo los de `immutable`). Por defecto, sí. */
  readonly prune?: boolean;
  /** Memoria de la Lambda que sube los ficheros, en MB. Por defecto, 512. */
  readonly memoryLimit?: number;
}

export interface StaticSiteProps {
  /** El bucket con los ficheros (de {@link SiteBucket}). */
  readonly bucket: s3.IBucket | SiteBucket;
  /**
   * SPA: una función de CloudFront sirve `index.html` en cualquier ruta sin extensión. Con `false`,
   * es una distribución de ficheros (por ejemplo, `media`). Por defecto, SPA.
   */
  readonly spa?: boolean;
  /** Dominio propio, por ejemplo `app.example.com`. */
  readonly domainName?: string;
  /** Certificado en `us-east-1`, que es donde CloudFront lo exige ({@link CloudFrontCertificate}). */
  readonly certificate?: acm.ICertificate;
  /** Zona en la que se crea el alias. */
  readonly hostedZone?: route53.IHostedZone;
  /** Cabecera `X-Robots-Tag: noindex` para que los buscadores no la indexen. Por defecto, no. */
  readonly noIndex?: boolean;
  /**
   * Content-Security-Policy: los orígenes que admite cada directiva, sumados a la de por defecto (solo
   * recursos del mismo origen, {@link contentSecurityPolicy}), o el texto entero.
   */
  readonly contentSecurityPolicy?: ContentSecurityPolicyOrigins | string;
  /** La web compilada, que se sube al desplegar con el `config.json` del entorno. Por defecto, nada: se sube aparte. */
  readonly content?: SiteContentOptions;
  /** Por defecto, `PRICE_CLASS_100` (Europa y Norteamérica). */
  readonly priceClass?: cloudfront.PriceClass;
  readonly comment?: string;
  /** Bucket para los registros de acceso de CloudFront. Por defecto, sin registros. */
  readonly logBucket?: s3.IBucket;
}

/** `CachingDisabled`, la política de caché de AWS que no guarda nada. */
const CACHING_DISABLED = cloudfront.CachePolicy.CACHING_DISABLED;

/**
 * La CSP de una web: solo recursos del mismo origen, más los orígenes de cada directiva. Las imágenes y
 * las fuentes admiten además `data:`, y los estilos, `'unsafe-inline'`. No deja incrustar la web en
 * otra (`frame-ancestors 'none'`) ni cargar plugins (`object-src 'none'`).
 */
export function contentSecurityPolicy(origins: ContentSecurityPolicyOrigins = {}): string {
  const sources = (base: string[], directive: string, extra: readonly string[] | undefined) => [...base, ...validSources(directive, extra ?? [])].join(' ');
  return [
    "default-src 'self'",
    `script-src ${sources(["'self'"], 'scriptSrc', origins.scriptSrc)}`,
    `style-src ${sources(["'self'", "'unsafe-inline'"], 'styleSrc', origins.styleSrc)}`,
    `img-src ${sources(["'self'", 'data:'], 'imgSrc', origins.imgSrc)}`,
    `font-src ${sources(["'self'", 'data:'], 'fontSrc', origins.fontSrc)}`,
    `connect-src ${sources(["'self'"], 'connectSrc', origins.connectSrc)}`,
    `frame-src ${sources(["'self'"], 'frameSrc', origins.frameSrc)}`,
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

/** Los orígenes de una directiva, sin repetir. Rechaza lo que rompería la cabecera o lo abriría todo. */
function validSources(directive: string, sources: readonly string[]): string[] {
  for (const source of sources) {
    if (Token.isUnresolved(source)) continue;
    if (source.length === 0 || /[\s;,]/.test(source)) throw new Error(`CSP: el origen "${source}" de ${directive} no puede estar vacío ni llevar espacios, ";" o ",".`);
    if (source === '*' || source === 'https:' || source === 'http:') throw new Error(`CSP: "${source}" en ${directive} admite cualquier origen; da los orígenes uno a uno.`);
  }
  return [...new Set(sources)];
}

/** Función de CloudFront (viewer request) de una SPA: las rutas sin extensión sirven `index.html`. */
export const SPA_REWRITE_CODE = `function handler(event) {
  var request = event.request;
  var last = request.uri.split('/').pop();
  if (last === '' || last.indexOf('.') === -1) {
    request.uri = '/index.html';
  }
  return request;
}`;

/**
 * Web estática en CloudFront sobre un bucket privado (Origin Access Control), con TLS 1.2 o superior,
 * HTTP/3, cabeceras de seguridad (CSP, HSTS…), `noindex` opcional y, en una SPA, una función que sirve
 * `index.html` en cualquier ruta.
 *
 * ```ts
 * new StaticSite(this, 'Account', {
 *   bucket: accountBucket, // SiteBucket del stack con estado
 *   domainName: 'account.example.com',
 *   certificate,           // de CloudFrontCertificate, en us-east-1
 *   hostedZone: zone,
 *   noIndex: true,
 * });
 * ```
 */
export class StaticSite extends Construct {
  readonly distribution: cloudfront.Distribution;
  readonly responseHeadersPolicy: cloudfront.ResponseHeadersPolicy;
  readonly rewriteFunction?: cloudfront.Function;
  /** La dirección de la web: su dominio propio o, sin él, el de CloudFront (`https://d111111abcdef8.cloudfront.net`). */
  readonly url: string;

  constructor(scope: Construct, id: string, props: StaticSiteProps) {
    super(scope, id);
    const spa = props.spa ?? true;
    if (props.domainName !== undefined && props.certificate === undefined) {
      throw new Error(`${this.node.path}: el dominio propio necesita \`certificate\` (en us-east-1).`);
    }
    if (props.certificate !== undefined) assertUsEast1(this, props.certificate);

    // Una referencia importada: la política del bucket ya deja leer a CloudFront (SiteBucket), y así
    // la distribución no modifica el stack del bucket ni crea una referencia circular.
    const source = props.bucket instanceof SiteBucket ? props.bucket.bucket : props.bucket;
    const bucket = s3.Bucket.fromBucketAttributes(this, 'Bucket', {
      bucketArn: source.bucketArn,
      bucketName: source.bucketName,
      bucketRegionalDomainName: source.bucketRegionalDomainName,
    });
    Annotations.of(this).acknowledgeWarning('@aws-cdk/aws-cloudfront-origins:updateImportedBucketPolicyOac', 'SiteBucket ya deja leer a CloudFront');

    this.responseHeadersPolicy = new cloudfront.ResponseHeadersPolicy(this, 'Headers', {
      comment: `Cabeceras de seguridad de ${this.node.path}`.slice(0, 128),
      securityHeadersBehavior: {
        contentSecurityPolicy: {
          contentSecurityPolicy: typeof props.contentSecurityPolicy === 'string' ? props.contentSecurityPolicy : contentSecurityPolicy(props.contentSecurityPolicy),
          override: true,
        },
        strictTransportSecurity: { accessControlMaxAge: Duration.days(730), includeSubdomains: true, preload: true, override: true },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN, override: true },
      },
      customHeadersBehavior:
        props.noIndex === true ? { customHeaders: [{ header: 'X-Robots-Tag', value: 'noindex, nofollow', override: true }] } : undefined,
    });

    if (spa) {
      this.rewriteFunction = new cloudfront.Function(this, 'SpaRewrite', {
        code: cloudfront.FunctionCode.fromInline(SPA_REWRITE_CODE),
        runtime: cloudfront.FunctionRuntime.JS_2_0,
        comment: 'Sirve index.html en las rutas de la SPA',
      });
    }

    const origin = origins.S3BucketOrigin.withOriginAccessControl(bucket);
    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: props.comment,
      defaultBehavior: {
        origin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: this.responseHeadersPolicy,
        compress: true,
        functionAssociations:
          this.rewriteFunction === undefined ? undefined : [{ function: this.rewriteFunction, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
      },
      defaultRootObject: spa ? 'index.html' : undefined,
      domainNames: props.domainName === undefined ? undefined : [props.domainName],
      certificate: props.certificate,
      // Sin certificado propio, CloudFront usa el suyo, con una política fija: la versión mínima no aplica.
      minimumProtocolVersion: props.certificate === undefined ? undefined : cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass: props.priceClass ?? cloudfront.PriceClass.PRICE_CLASS_100,
      enableIpv6: true,
      enableLogging: props.logBucket !== undefined,
      logBucket: props.logBucket,
    });
    this.url = `https://${props.domainName ?? this.distribution.distributionDomainName}`;

    if (props.domainName !== undefined && props.hostedZone !== undefined) {
      const target = route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(this.distribution));
      new route53.ARecord(this, 'AliasIpv4', { zone: props.hostedZone, recordName: props.domainName, target });
      new route53.AaaaRecord(this, 'AliasIpv6', { zone: props.hostedZone, recordName: props.domainName, target });
    }

    if (props.content !== undefined) this.deployContent(bucket, origin, props.content);
  }

  get distributionDomainName(): string {
    return this.distribution.distributionDomainName;
  }

  /**
   * Sube la web en tres partes: los ficheros con hash (caché de un año, sin borrar los anteriores), el
   * `config.json` del entorno (sin caché, también en CloudFront) y el resto (revalidados en cada
   * visita), que va el último e invalida la caché de CloudFront.
   */
  private deployContent(bucket: s3.IBucket, origin: cloudfront.IOrigin, content: SiteContentOptions): void {
    const directory = resolve(content.directory);
    if (!existsSync(directory) || !statSync(directory).isDirectory()) {
      throw new Error(`${this.node.path}: no existe el directorio de la web ${directory}; compílala antes de generar.`);
    }
    const configFileName = content.configFileName ?? 'config.json';
    if (!/^[A-Za-z0-9._-]+$/.test(configFileName)) throw new Error(`${this.node.path}: \`configFileName\` es un nombre de fichero en la raíz: "${configFileName}".`);
    const immutable = [...(content.immutable ?? ['assets/*'])];
    const memoryLimit = content.memoryLimit ?? 512;
    const source = s3deploy.Source.asset(directory);
    const { CacheControl } = s3deploy;

    const deployments: s3deploy.BucketDeployment[] = [];
    if (immutable.length > 0) {
      deployments.push(
        new s3deploy.BucketDeployment(this, 'DeployImmutable', {
          sources: [source],
          destinationBucket: bucket,
          exclude: ['*'],
          include: immutable,
          cacheControl: [CacheControl.setPublic(), CacheControl.maxAge(Duration.days(365)), CacheControl.immutable()],
          prune: false,
          memoryLimit,
        }),
      );
    }
    if (content.config !== undefined) {
      deployments.push(
        new s3deploy.BucketDeployment(this, 'DeployConfig', {
          sources: [s3deploy.Source.jsonData(configFileName, content.config)],
          destinationBucket: bucket,
          cacheControl: [CacheControl.noStore()],
          contentType: 'application/json',
          prune: false,
          memoryLimit,
        }),
      );
      this.distribution.addBehavior(configFileName, origin, {
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: CACHING_DISABLED,
        responseHeadersPolicy: this.responseHeadersPolicy,
        compress: true,
      });
    }
    const excluded = content.config === undefined ? immutable : [...immutable, configFileName];
    const files = new s3deploy.BucketDeployment(this, 'DeployFiles', {
      sources: [source],
      destinationBucket: bucket,
      exclude: excluded.length === 0 ? undefined : excluded,
      cacheControl: [CacheControl.setPublic(), CacheControl.maxAge(Duration.seconds(0)), CacheControl.mustRevalidate()],
      prune: content.prune ?? true,
      distribution: this.distribution,
      distributionPaths: ['/*'],
      memoryLimit,
    });
    for (const deployment of deployments) files.node.addDependency(deployment);
  }
}

export interface CloudFrontCertificateProps {
  /** Dominio principal del certificado. */
  readonly domainName: string;
  /** Otros nombres (por ejemplo, el dominio del inicio de sesión). */
  readonly subjectAlternativeNames?: readonly string[];
  /** Zona en la que se valida por DNS. */
  readonly hostedZone: route53.IHostedZone;
}

/**
 * Certificado para CloudFront o para el dominio propio de Cognito, que AWS exige en `us-east-1`. Va en
 * un stack de esa región; los stacks que lo usan en otra región necesitan `crossRegionReferences: true`.
 */
export class CloudFrontCertificate extends Construct {
  readonly certificate: acm.Certificate;

  constructor(scope: Construct, id: string, props: CloudFrontCertificateProps) {
    super(scope, id);
    const region = Stack.of(this).region;
    if (Token.isUnresolved(region) || region !== 'us-east-1') {
      throw new Error(`${this.node.path}: el certificado tiene que ir en un stack de us-east-1 (este es de ${Token.isUnresolved(region) ? 'una región sin fijar' : region}).`);
    }
    this.certificate = new acm.Certificate(this, 'Certificate', {
      domainName: props.domainName,
      subjectAlternativeNames: props.subjectAlternativeNames === undefined ? undefined : [...props.subjectAlternativeNames],
      validation: acm.CertificateValidation.fromDns(props.hostedZone),
    });
  }

  get certificateArn(): string {
    return this.certificate.certificateArn;
  }
}

/** Falla si se sabe que el certificado no está en `us-east-1`. */
function assertUsEast1(scope: Construct, certificate: acm.ICertificate): void {
  let region: string | undefined;
  if (!Token.isUnresolved(certificate.certificateArn)) {
    region = certificate.certificateArn.split(':')[3];
  } else if (certificate instanceof Construct && !Token.isUnresolved(Stack.of(certificate).region)) {
    region = Stack.of(certificate).region;
  }
  if (region !== undefined && region !== 'us-east-1') {
    throw new Error(`${scope.node.path}: CloudFront exige el certificado en us-east-1, y este es de ${region}.`);
  }
}
