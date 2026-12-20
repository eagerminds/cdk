import { App } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { describe, expect, it } from 'vitest';
import { CloudFrontCertificate, contentSecurityPolicy, SiteBucket, SPA_REWRITE_CODE, StaticSite } from '../src/index.js';
import { actions, fixture, testStack } from './helpers.js';

describe('SiteBucket', () => {
  it('crea un bucket privado, cifrado, con versiones, que solo deja leer a CloudFront de la cuenta', () => {
    const stack = testStack();
    new SiteBucket(stack, 'Site');
    const template = Template.fromStack(stack);
    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      Properties: Match.objectLike({
        PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
        BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
        VersioningConfiguration: { Status: 'Enabled' },
      }),
    });
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
          Match.objectLike({
            Principal: { Service: 'cloudfront.amazonaws.com' },
            Action: 's3:GetObject',
            Condition: Match.objectLike({ StringEquals: { 'AWS:SourceAccount': '123456789012' } }),
          }),
        ]),
      },
    });
  });

  it('variante de ficheros: CORS para subir con enlaces firmados y permiso de subir y consultar en un prefijo, con ListBucket', () => {
    const stack = testStack();
    const media = new SiteBucket(stack, 'Media', { uploadOrigins: ['https://admin.example.com'], allowCloudFrontList: true });
    media.grantUpload(new iam.Role(stack, 'Ads', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') }), 'ads/');
    const template = Template.fromStack(stack);
    template.hasResourceProperties('AWS::S3::Bucket', {
      CorsConfiguration: { CorsRules: [Match.objectLike({ AllowedOrigins: ['https://admin.example.com'], AllowedMethods: Match.arrayWith(['PUT']) })] },
    });
    template.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Principal: { Service: 'cloudfront.amazonaws.com' }, Action: 's3:ListBucket' })]) },
    });
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: [
          Match.objectLike({ Action: actions('s3:PutObject', 's3:GetObject'), Resource: { 'Fn::Join': ['', [Match.anyValue(), '/ads/*']] } }),
          Match.objectLike({ Action: 's3:ListBucket', Condition: { StringLike: { 's3:prefix': ['ads/*', 'ads/'] } } }),
        ],
      },
    });
  });
});

describe('StaticSite', () => {
  it('SPA en CloudFront con OAC, TLS 1.2, HTTP/3, cabeceras de seguridad, noindex y la función de index.html', () => {
    const app = new App();
    const core = testStack({ app, id: 'Core' });
    const web = testStack({ app, id: 'Web', crossRegionReferences: true });
    const bucket = new SiteBucket(core, 'Account');
    const zone = route53.HostedZone.fromHostedZoneAttributes(web, 'Zone', { hostedZoneId: 'Z1', zoneName: 'example.com' });
    const certificate = acm.Certificate.fromCertificateArn(web, 'Cert', 'arn:aws:acm:us-east-1:123456789012:certificate/abc');
    const site = new StaticSite(web, 'Account', { bucket, domainName: 'account.example.com', certificate, hostedZone: zone, noIndex: true });
    expect(site.url).toBe('https://account.example.com');
    const template = Template.fromStack(web);

    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        Aliases: ['account.example.com'],
        HttpVersion: 'http2and3',
        DefaultRootObject: 'index.html',
        ViewerCertificate: Match.objectLike({ MinimumProtocolVersion: 'TLSv1.2_2021', SslSupportMethod: 'sni-only' }),
        DefaultCacheBehavior: Match.objectLike({
          ViewerProtocolPolicy: 'redirect-to-https',
          FunctionAssociations: [Match.objectLike({ EventType: 'viewer-request' })],
        }),
        Origins: [Match.objectLike({ OriginAccessControlId: Match.anyValue() })],
      }),
    });
    template.hasResourceProperties('AWS::CloudFront::OriginAccessControl', { OriginAccessControlConfig: Match.objectLike({ SigningBehavior: 'always' }) });
    template.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: Match.objectLike({
          ContentSecurityPolicy: Match.objectLike({ ContentSecurityPolicy: Match.stringLikeRegexp("default-src 'self'") }),
          StrictTransportSecurity: Match.objectLike({ AccessControlMaxAgeSec: 63072000, IncludeSubdomains: true }),
        }),
        CustomHeadersConfig: { Items: [{ Header: 'X-Robots-Tag', Value: 'noindex, nofollow', Override: true }] },
      }),
    });
    template.hasResourceProperties('AWS::CloudFront::Function', { FunctionConfig: Match.objectLike({ Runtime: 'cloudfront-js-2.0' }) });
    template.resourceCountIs('AWS::Route53::RecordSet', 2);
    // La distribución no toca el stack del bucket: no hay referencia circular.
    Template.fromStack(core).resourceCountIs('AWS::CloudFront::Distribution', 0);
    expect(core.dependencies).not.toContain(web);
    Annotations.fromStack(web).hasNoWarning('*', Match.stringLikeRegexp('bucket policy'));
  });

  it('variante de ficheros sin función ni index.html', () => {
    const stack = testStack();
    const site = new StaticSite(stack, 'Media', { bucket: new SiteBucket(stack, 'Bucket'), spa: false });
    expect(Annotations.fromStack(stack).findWarning('*', Match.anyValue())).toEqual([]);
    expect(stack.resolve(site.url)).toEqual({ 'Fn::Join': ['', ['https://', { 'Fn::GetAtt': [expect.stringMatching(/^MediaDistribution/), 'DomainName'] }]] });
    const template = Template.fromStack(stack);
    template.resourceCountIs('AWS::CloudFront::Function', 0);
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({ DefaultRootObject: Match.absent() }),
    });
  });

  it('construye la CSP con los orígenes de cada directiva, sobre una de solo el mismo origen', () => {
    const app = new App();
    const core = testStack({ app, id: 'Core' });
    const web = testStack({ app, id: 'Web' });
    const media = new SiteBucket(core, 'Media', { uploadOrigins: ['https://admin.example.com'] });
    new StaticSite(web, 'Admin', {
      bucket: new SiteBucket(core, 'Admin'),
      contentSecurityPolicy: {
        connectSrc: ['https://api.example.com', 'https://admin-login.example.com', media.uploadOrigin],
        imgSrc: ['https://media.example.com'],
        scriptSrc: ['https://cdn.paddle.com'],
        frameSrc: ['https://buy.paddle.com'],
      },
    });
    const policy = Object.values(Template.fromStack(web).findResources('AWS::CloudFront::ResponseHeadersPolicy'))[0]?.Properties.ResponseHeadersPolicyConfig
      .SecurityHeadersConfig.ContentSecurityPolicy.ContentSecurityPolicy;
    const text = JSON.stringify(policy);
    expect(text).toContain("script-src 'self' https://cdn.paddle.com;");
    expect(text).toContain("img-src 'self' data: https://media.example.com;");
    expect(text).toContain("frame-src 'self' https://buy.paddle.com;");
    expect(text).toMatch(/connect-src 'self' https:\/\/api\.example\.com https:\/\/admin-login\.example\.com https:\/\/".*MediaBucket/);
    expect(text).toContain("frame-ancestors 'none'");
  });

  it('la CSP por defecto solo admite el mismo origen, y rechaza orígenes que rompen la cabecera o admiten cualquiera', () => {
    expect(contentSecurityPolicy()).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; " +
        "frame-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
    );
    expect(() => contentSecurityPolicy({ connectSrc: ['https://a.com; script-src *'] })).toThrow(/no puede estar vacío ni llevar espacios/);
    expect(() => contentSecurityPolicy({ imgSrc: ['https:'] })).toThrow(/admite cualquier origen/);
    expect(() => contentSecurityPolicy({ scriptSrc: ['*'] })).toThrow(/admite cualquier origen/);
  });

  it('sube la web con caché de un año en los ficheros con hash, el config.json del entorno sin caché y el resto revalidado, e invalida CloudFront', () => {
    const app = new App();
    const core = testStack({ app, id: 'Core' });
    const web = testStack({ app, id: 'Web' });
    const api = new SiteBucket(core, 'Other');
    new StaticSite(web, 'Account', {
      bucket: new SiteBucket(core, 'Account'),
      content: { directory: fixture('web'), config: { apiUrl: 'https://api.example.com', clientId: api.bucketName, region: 'eu-west-1' } },
    });
    const template = Template.fromStack(web);
    const deployments = Object.entries(template.findResources('Custom::CDKBucketDeployment'));
    const byId = (id: string) => deployments.find(([logicalId]) => logicalId.startsWith(`Account${id}`))?.[1];
    expect(deployments).toHaveLength(3);

    const immutable = byId('DeployImmutable');
    expect(immutable?.Properties).toMatchObject({ Exclude: ['*'], Include: ['assets/*'], Prune: false, SystemMetadata: { 'cache-control': 'public, max-age=31536000, immutable' } });
    const config = byId('DeployConfig');
    expect(config?.Properties).toMatchObject({ Prune: false, SystemMetadata: { 'cache-control': 'no-store', 'content-type': 'application/json' } });
    expect(JSON.stringify(config?.Properties.SourceMarkers)).toContain('OtherBucket');
    const files = byId('DeployFiles');
    expect(files?.Properties).toMatchObject({
      Exclude: ['assets/*', 'config.json'],
      Prune: true,
      DistributionPaths: ['/*'],
      SystemMetadata: { 'cache-control': 'public, max-age=0, must-revalidate' },
    });
    expect(files?.DependsOn).toEqual(expect.arrayContaining([expect.stringMatching(/^AccountDeployImmutable/), expect.stringMatching(/^AccountDeployConfig/)]));

    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        CacheBehaviors: [Match.objectLike({ PathPattern: 'config.json', CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad', ViewerProtocolPolicy: 'redirect-to-https' })],
      }),
    });
  });

  it('sin config sube también el config.json de la compilación, y rechaza un directorio que no existe', () => {
    const stack = testStack();
    new StaticSite(stack, 'Site', { bucket: new SiteBucket(stack, 'Bucket'), content: { directory: fixture('web'), immutable: [] } });
    const template = Template.fromStack(stack);
    const deployments = Object.values(template.findResources('Custom::CDKBucketDeployment'));
    expect(deployments).toHaveLength(1);
    expect(deployments[0]?.Properties.Exclude).toBeUndefined();
    template.hasResourceProperties('AWS::CloudFront::Distribution', { DistributionConfig: Match.objectLike({ CacheBehaviors: Match.absent() }) });
    expect(() => new StaticSite(stack, 'Missing', { bucket: new SiteBucket(stack, 'Other'), content: { directory: fixture('no-web') } })).toThrow(/no existe el directorio de la web/);
  });

  it('rechaza un certificado que no está en us-east-1', () => {
    const stack = testStack();
    const certificate = acm.Certificate.fromCertificateArn(stack, 'Cert', 'arn:aws:acm:eu-west-1:123456789012:certificate/abc');
    expect(() => new StaticSite(stack, 'Site', { bucket: new SiteBucket(stack, 'Bucket'), domainName: 'a.example.com', certificate })).toThrow(
      /exige el certificado en us-east-1/,
    );
  });

  it('la función sirve index.html en las rutas sin extensión', () => {
    const handler = new Function(`${SPA_REWRITE_CODE}; return handler;`)() as (event: { request: { uri: string } }) => { uri: string };
    expect(handler({ request: { uri: '/auth/callback' } }).uri).toBe('/index.html');
    expect(handler({ request: { uri: '/' } }).uri).toBe('/index.html');
    expect(handler({ request: { uri: '/assets/app.3f2a.js' } }).uri).toBe('/assets/app.3f2a.js');
  });
});

describe('CloudFrontCertificate', () => {
  it('se crea en us-east-1 con validación por DNS', () => {
    const stack = testStack({ env: { account: '123456789012', region: 'us-east-1' } });
    const zone = route53.HostedZone.fromHostedZoneAttributes(stack, 'Zone', { hostedZoneId: 'Z1', zoneName: 'example.com' });
    new CloudFrontCertificate(stack, 'Cert', { domainName: 'account.example.com', subjectAlternativeNames: ['admin.example.com'], hostedZone: zone });
    Template.fromStack(stack).hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: 'account.example.com',
      SubjectAlternativeNames: ['admin.example.com'],
      ValidationMethod: 'DNS',
    });
  });

  it('falla en otra región', () => {
    const stack = testStack();
    const zone = route53.HostedZone.fromHostedZoneAttributes(stack, 'Zone', { hostedZoneId: 'Z1', zoneName: 'example.com' });
    expect(() => new CloudFrontCertificate(stack, 'Cert', { domainName: 'a.example.com', hostedZone: zone })).toThrow(/tiene que ir en un stack de us-east-1/);
  });
});
