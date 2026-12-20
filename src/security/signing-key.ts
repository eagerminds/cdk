import { Annotations, Duration, Lazy, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Construct } from 'constructs';
import { catalog } from '../i18n/language.js';

const messages = catalog({
  en: {
    pendingWindow: (path: string) => `${path}: \`pendingWindow\` goes from 7 to 30 days.`,
    signerOutsideStack: (principal: string) => `${principal}: the role can only sign if its ARN is in \`signers\`.`,
  },
  es: {
    pendingWindow: (path: string) => `${path}: \`pendingWindow\` va de 7 a 30 días.`,
    signerOutsideStack: (principal: string) => `${principal}: el rol solo podrá firmar si su ARN está en \`signers\`.`,
  },
});

export interface SigningKeyProps {
  /** The key's alias, without `alias/`. */
  readonly alias?: string;
  readonly description?: string;
  /**
   * ARNs of the roles that can sign (wildcards allowed, like `arn:aws:iam::123456789012:role/entitlements-*`).
   * Nobody else can, even with permission in IAM. Roles in the same stack that get
   * {@link SigningKey.grantSign} are added automatically; those in other stacks must be named here.
   */
  readonly signers?: readonly string[];
  /** Waiting period before the key is deleted. Default: 30 days (the maximum). */
  readonly pendingWindow?: Duration;
  /** What happens to the key when it is removed from the stack. Default: it is kept. */
  readonly removalPolicy?: RemovalPolicy;
}

/**
 * An asymmetric Ed25519 KMS key (`ECC_NIST_EDWARDS25519`) for signing. Only the given roles can sign
 * (an explicit deny for anyone else), and anyone in the account can read the public key.
 *
 * ```ts
 * const key = new SigningKey(this, 'LicenseKey', { alias: 'license-signing', signers: [entitlementsRoleArn] });
 * ```
 */
export class SigningKey extends Construct {
  readonly key: kms.Key;
  private readonly signers: string[];

  constructor(scope: Construct, id: string, props: SigningKeyProps = {}) {
    super(scope, id);
    this.signers = [...(props.signers ?? [])];
    const pendingWindow = props.pendingWindow ?? Duration.days(30);
    if (pendingWindow.toDays() < 7 || pendingWindow.toDays() > 30) throw new Error(messages(this).pendingWindow(this.node.path));
    const stack = Stack.of(this);

    this.key = new kms.Key(this, 'Key', {
      keySpec: kms.KeySpec.ECC_NIST_EDWARDS25519,
      keyUsage: kms.KeyUsage.SIGN_VERIFY,
      description: props.description ?? 'Ed25519 signing key',
      alias: props.alias,
      pendingWindow,
      removalPolicy: props.removalPolicy ?? RemovalPolicy.RETAIN,
    });
    this.key.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'ReadPublicKeyFromAccount',
        principals: [new iam.AnyPrincipal()],
        actions: ['kms:GetPublicKey', 'kms:DescribeKey'],
        resources: ['*'],
        conditions: { StringEquals: { 'kms:CallerAccount': stack.account } },
      }),
    );
    this.key.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'OnlySignersCanSign',
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ['kms:Sign'],
        resources: ['*'],
        conditions: {
          ArnNotLike: {
            // Without signers, only the account's root user (which can do anything anyway).
            'aws:PrincipalArn': Lazy.list({
              produce: () => (this.signers.length > 0 ? this.signers : [`arn:${stack.partition}:iam::${stack.account}:root`]),
            }),
          },
        },
      }),
    );
  }

  get keyArn(): string {
    return this.key.keyArn;
  }

  get keyId(): string {
    return this.key.keyId;
  }

  /**
   * Permission to sign. If the role is in the same stack as the key, it is added to the signers;
   * otherwise it must be in `signers` (or the key's deny stops it).
   */
  grantSign(grantee: iam.IGrantable): iam.Grant {
    const principal = grantee.grantPrincipal;
    if (principal instanceof iam.Role && Stack.of(principal) === Stack.of(this)) {
      this.signers.push(principal.roleArn);
    } else {
      Annotations.of(this).addInfo(messages(this).signerOutsideStack(String(principal)));
    }
    return iam.Grant.addToPrincipal({ grantee, actions: ['kms:Sign'], resourceArns: [this.key.keyArn] });
  }

  /** Permission to read the public key (anyone in the account already can: this makes it explicit in its role). */
  grantPublicKey(grantee: iam.IGrantable): iam.Grant {
    return iam.Grant.addToPrincipal({ grantee, actions: ['kms:GetPublicKey', 'kms:DescribeKey'], resourceArns: [this.key.keyArn] });
  }
}
