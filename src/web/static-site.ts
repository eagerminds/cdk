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
import { Construct, type IConstruct } from 'constructs';
import { catalog, type Language } from '../i18n/language.js';

const messages = catalog({
  en: {
    wildcardCors: (path: string) => `${path}: CORS with "*" is not allowed; list the origins one by one.`,
    noPrefix: (path: string) => `${path}: give a prefix (for example, "ads/").`,
    badSource: (source: string, directive: string) => `CSP: the source "${source}" of ${directive} cannot be empty or contain spaces, ";" or ",".`,
    anySource: (source: string, directive: string) => `CSP: "${source}" in ${directive} allows any origin; list the origins one by one.`,
    noCertificate: (path: string) => `${path}: the custom domain needs \`certificate\` (in us-east-1).`,
    noDirectory: (path: string, directory: string) => `${path}: the website directory ${directory} does not exist; build it before synthesizing.`,
    configFileName: (path: string, name: string) => `${path}: \`configFileName\` is a file name at the root: "${name}".`,
    certificateStack: (path: string, region: string | undefined) =>
      `${path}: the certificate must go in a us-east-1 stack (this one is in ${region ?? 'an unresolved region'}).`,
    certificateRegion: (path: string, region: string) => `${path}: CloudFront requires the certificate in us-east-1, and this one is in ${region}.`,
  },
  es: {
    wildcardCors: (path: string) => `${path}: CORS con "*" no se admite; da los orígenes uno a uno.`,
    noPrefix: (path: string) => `${path}: indica un prefijo (por ejemplo, "ads/").`,
    badSource: (source: string, directive: string) => `CSP: el origen "${source}" de ${directive} no puede estar vacío ni llevar espacios, ";" o ",".`,
    anySource: (source: string, directive: string) => `CSP: "${source}" en ${directive} admite cualquier origen; da los orígenes uno a uno.`,
    noCertificate: (path: string) => `${path}: el dominio propio necesita \`certificate\` (en us-east-1).`,
    noDirectory: (path: string, directory: string) => `${path}: no existe el directorio de la web ${directory}; compílala antes de generar.`,
    configFileName: (path: string, name: string) => `${path}: \`configFileName\` es un nombre de fichero en la raíz: "${name}".`,
    certificateStack: (path: string, region: string | undefined) =>
      `${path}: el certificado tiene que ir en un stack de us-east-1 (este es de ${region ?? 'una región sin fijar'}).`,
    certificateRegion: (path: string, region: string) => `${path}: CloudFront exige el certificado en us-east-1, y este es de ${region}.`,
  },
});

export interface SiteBucketProps {
  readonly bucketName?: string;
  /**
   * CORS to upload directly with signed URLs from these origins (for example, the back office).
   * Default: no CORS.
   */
  readonly uploadOrigins?: readonly string[];
  /**
   * Lets CloudFront list the bucket, so a missing file gives `404` instead of `403`. Default: no (in a
   * SPA, the function already serves `index.html`).
   */
  readonly allowCloudFrontList?: boolean;
  /** Object versions, with the old ones deleted after 30 days. Default: on. */
  readonly versioned?: boolean;
  /** Default: kept. */
  readonly removalPolicy?: RemovalPolicy;
}

/**
 * A private bucket for a website or for files: no public access, encrypted, TLS only. It goes in the
 * stateful stack; it lets the account's CloudFront distributions read (Origin Access Control) without
 * pointing to any, so {@link StaticSite} can go in a separate stack.
 */
export class SiteBucket extends Construct {
  readonly bucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: SiteBucketProps = {}) {
    super(scope, id);
    const versioned = props.versioned ?? true;
    const uploadOrigins = props.uploadOrigins ?? [];
    if (uploadOrigins.includes('*')) throw new Error(messages(this).wildcardCors(this.node.path));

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
   * The origin of uploads with signed URLs (`https://<bucket>.s3.<region>.amazonaws.com`), for the
   * `connect-src` of the CSP of the website that uploads.
   */
  get uploadOrigin(): string {
    return `https://${this.bucket.bucketRegionalDomainName}`;
  }

  /**
   * Permission to upload and look up in a prefix (for example, `ads/`). Looking up includes
   * `s3:ListBucket` on that prefix: without it, S3 answers `403` instead of `404` for a missing file.
   */
  grantUpload(grantee: iam.IGrantable, prefix: string): void {
    const clean = prefix.replace(/^\/+/, '');
    if (clean.length === 0) throw new Error(messages(this).noPrefix(this.node.path));
    const pattern = clean.endsWith('/') ? `${clean}*` : `${clean}/*`;
    grantee.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({ actions: ['s3:PutObject', 's3:GetObject'], resources: [this.bucket.arnForObjects(pattern)] }),
    );
    grantee.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({ actions: ['s3:ListBucket'], resources: [this.bucket.bucketArn], conditions: { StringLike: { 's3:prefix': [pattern, clean] } } }),
    );
  }

  /** Permission to publish the website: upload, delete and list the whole bucket (for deployment from CI). */
  grantDeploy(grantee: iam.IGrantable): iam.Grant {
    return this.bucket.grantReadWrite(grantee);
  }
}

/** Origins the CSP allows in each directive, besides its own (`'self'`). */
export interface ContentSecurityPolicyOrigins {
  /**
   * Where the website calls: the API, the login domain, `https://cognito-idp.<region>.amazonaws.com`
   * (calls with the person's token), uploads to S3 ({@link SiteBucket.uploadOrigin})…
   */
  readonly connectSrc?: readonly string[];
  /** Where it loads images from, besides `data:`: for example, the images domain. */
  readonly imgSrc?: readonly string[];
  /** Third-party scripts, for example Paddle.js. */
  readonly scriptSrc?: readonly string[];
  /** Embedded frames, for example Paddle's checkout. Without origins, only its own. */
  readonly frameSrc?: readonly string[];
  readonly styleSrc?: readonly string[];
  readonly fontSrc?: readonly string[];
}

/** The built website that is uploaded to the bucket on deployment, with the environment's `config.json`. */
export interface SiteContentOptions {
  /** Directory with the built website, for example `apps/account/dist`. */
  readonly directory: string;
  /**
   * Environment values, written to `configFileName` on deployment and served without cache: so the
   * same build works for every environment. They accept values from other stacks (the API root, the
   * Cognito application…).
   */
  readonly config?: Readonly<Record<string, unknown>>;
  /** Default: `config.json`. */
  readonly configFileName?: string;
  /**
   * Files with a hash in their name: served with a one-year cache (`immutable`), and those of previous
   * versions are not deleted, for whoever still has the previous one open. Default: `assets/*` (Vite).
   * The rest (`index.html`, `favicon.ico`…) is revalidated on every visit.
   */
  readonly immutable?: readonly string[];
  /** Deletes from the bucket the files no longer in the build (except those of `immutable`). Default: yes. */
  readonly prune?: boolean;
  /** Memory of the function that uploads the files, in MB. Default: 512. */
  readonly memoryLimit?: number;
}

export interface StaticSiteProps {
  /** The bucket with the files (from {@link SiteBucket}). */
  readonly bucket: s3.IBucket | SiteBucket;
  /**
   * SPA: a CloudFront function serves `index.html` on any path without an extension. With `false`, it
   * is a file distribution (for example, `media`). Default: SPA.
   */
  readonly spa?: boolean;
  /** Custom domain, for example `app.example.com`. */
  readonly domainName?: string;
  /** Certificate in `us-east-1`, which is where CloudFront requires it ({@link CloudFrontCertificate}). */
  readonly certificate?: acm.ICertificate;
  /** Zone the alias is created in. */
  readonly hostedZone?: route53.IHostedZone;
  /** `X-Robots-Tag: noindex` header so search engines do not index it. Default: no. */
  readonly noIndex?: boolean;
  /**
   * Content-Security-Policy: the origins each directive allows, added to the default one (only
   * same-origin resources, {@link contentSecurityPolicy}), or the whole text.
   */
  readonly contentSecurityPolicy?: ContentSecurityPolicyOrigins | string;
  /** The built website, uploaded on deployment with the environment's `config.json`. Default: none, it is uploaded separately. */
  readonly content?: SiteContentOptions;
  /** Default: `PRICE_CLASS_100` (Europe and North America). */
  readonly priceClass?: cloudfront.PriceClass;
  readonly comment?: string;
  /** Bucket for CloudFront access logs. Default: no logs. */
  readonly logBucket?: s3.IBucket;
}

/** `CachingDisabled`, the AWS cache policy that stores nothing. */
const CACHING_DISABLED = cloudfront.CachePolicy.CACHING_DISABLED;

/**
 * A website's CSP: only same-origin resources, plus the origins of each directive. Images and fonts
 * also allow `data:`, and styles `'unsafe-inline'`. It does not let the website be embedded in another
 * (`frame-ancestors 'none'`) or load plugins (`object-src 'none'`). Errors are in the language of
 * `scope`.
 */
export function contentSecurityPolicy(origins: ContentSecurityPolicyOrigins = {}, scope?: IConstruct | Language): string {
  const sources = (base: string[], directive: string, extra: readonly string[] | undefined) =>
    [...base, ...validSources(directive, extra ?? [], scope)].join(' ');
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

/** A directive's origins, without repeats. Rejects what would break the header or open it to everything. */
function validSources(directive: string, sources: readonly string[], scope: IConstruct | Language | undefined): string[] {
  for (const source of sources) {
    if (Token.isUnresolved(source)) continue;
    if (source.length === 0 || /[\s;,]/.test(source)) throw new Error(messages(scope).badSource(source, directive));
    if (source === '*' || source === 'https:' || source === 'http:') throw new Error(messages(scope).anySource(source, directive));
  }
  return [...new Set(sources)];
}

/** A SPA's CloudFront function (viewer request): paths without an extension serve `index.html`. */
export const SPA_REWRITE_CODE = `function handler(event) {
  var request = event.request;
  var last = request.uri.split('/').pop();
  if (last === '' || last.indexOf('.') === -1) {
    request.uri = '/index.html';
  }
  return request;
}`;

/**
 * A static website on CloudFront over a private bucket (Origin Access Control), with TLS 1.2 or later,
 * HTTP/3, security headers (CSP, HSTS…), optional `noindex` and, in a SPA, a function that serves
 * `index.html` on any path.
 *
 * ```ts
 * new StaticSite(this, 'Account', {
 *   bucket: accountBucket, // SiteBucket from the stateful stack
 *   domainName: 'account.example.com',
 *   certificate,           // from CloudFrontCertificate, in us-east-1
 *   hostedZone: zone,
 *   noIndex: true,
 * });
 * ```
 */
export class StaticSite extends Construct {
  readonly distribution: cloudfront.Distribution;
  readonly responseHeadersPolicy: cloudfront.ResponseHeadersPolicy;
  readonly rewriteFunction?: cloudfront.Function;
  /** The website's URL: its custom domain or, without one, CloudFront's (`https://d111111abcdef8.cloudfront.net`). */
  readonly url: string;

  constructor(scope: Construct, id: string, props: StaticSiteProps) {
    super(scope, id);
    const spa = props.spa ?? true;
    if (props.domainName !== undefined && props.certificate === undefined) throw new Error(messages(this).noCertificate(this.node.path));
    if (props.certificate !== undefined) assertUsEast1(this, props.certificate);

    // An imported reference: the bucket policy already lets CloudFront read (SiteBucket), so the
    // distribution does not modify the bucket's stack or create a circular reference.
    const source = props.bucket instanceof SiteBucket ? props.bucket.bucket : props.bucket;
    const bucket = s3.Bucket.fromBucketAttributes(this, 'Bucket', {
      bucketArn: source.bucketArn,
      bucketName: source.bucketName,
      bucketRegionalDomainName: source.bucketRegionalDomainName,
    });
    Annotations.of(this).acknowledgeWarning('@aws-cdk/aws-cloudfront-origins:updateImportedBucketPolicyOac', 'SiteBucket already lets CloudFront read');

    this.responseHeadersPolicy = new cloudfront.ResponseHeadersPolicy(this, 'Headers', {
      comment: `Security headers of ${this.node.path}`.slice(0, 128),
      securityHeadersBehavior: {
        contentSecurityPolicy: {
          contentSecurityPolicy: typeof props.contentSecurityPolicy === 'string' ? props.contentSecurityPolicy : contentSecurityPolicy(props.contentSecurityPolicy, this),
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
        comment: 'Serves index.html on the SPA paths',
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
      // Without a custom certificate, CloudFront uses its own, with a fixed policy: the minimum version does not apply.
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
   * Uploads the website in three parts: the hashed files (one-year cache, without deleting the previous
   * ones), the environment's `config.json` (no cache, also in CloudFront) and the rest (revalidated on
   * every visit), which goes last and invalidates CloudFront's cache.
   */
  private deployContent(bucket: s3.IBucket, origin: cloudfront.IOrigin, content: SiteContentOptions): void {
    const directory = resolve(content.directory);
    if (!existsSync(directory) || !statSync(directory).isDirectory()) throw new Error(messages(this).noDirectory(this.node.path, directory));
    const configFileName = content.configFileName ?? 'config.json';
    if (!/^[A-Za-z0-9._-]+$/.test(configFileName)) throw new Error(messages(this).configFileName(this.node.path, configFileName));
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
  /** The certificate's main domain. */
  readonly domainName: string;
  /** Other names (for example, the login domain). */
  readonly subjectAlternativeNames?: readonly string[];
  /** Zone where it is validated by DNS. */
  readonly hostedZone: route53.IHostedZone;
}

/**
 * A certificate for CloudFront or for Cognito's custom domain, which AWS requires in `us-east-1`. It
 * goes in a stack of that region; stacks that use it in another region need `crossRegionReferences: true`.
 */
export class CloudFrontCertificate extends Construct {
  readonly certificate: acm.Certificate;

  constructor(scope: Construct, id: string, props: CloudFrontCertificateProps) {
    super(scope, id);
    const region = Stack.of(this).region;
    if (Token.isUnresolved(region) || region !== 'us-east-1') {
      throw new Error(messages(this).certificateStack(this.node.path, Token.isUnresolved(region) ? undefined : region));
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

/** Fails if the certificate is known not to be in `us-east-1`. */
function assertUsEast1(scope: Construct, certificate: acm.ICertificate): void {
  let region: string | undefined;
  if (!Token.isUnresolved(certificate.certificateArn)) {
    region = certificate.certificateArn.split(':')[3];
  } else if (certificate instanceof Construct && !Token.isUnresolved(Stack.of(certificate).region)) {
    region = Stack.of(certificate).region;
  }
  if (region !== undefined && region !== 'us-east-1') {
    throw new Error(messages(scope).certificateRegion(scope.node.path, region));
  }
}
