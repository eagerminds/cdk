import { Annotations, Duration, Lazy, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Construct } from 'constructs';

export interface SigningKeyProps {
  /** Alias de la clave, sin `alias/`. */
  readonly alias?: string;
  readonly description?: string;
  /**
   * ARN de los roles que pueden firmar (admite comodines, como `arn:aws:iam::123456789012:role/permisos-*`).
   * Nadie más puede, aunque tenga permiso en IAM. Los roles del mismo stack que reciben
   * {@link SigningKey.grantSign} se añaden solos; los de otros stacks hay que nombrarlos aquí.
   */
  readonly signers?: readonly string[];
  /** Espera antes de borrar la clave. Por defecto, 30 días (el máximo). */
  readonly pendingWindow?: Duration;
  /** Qué pasa con la clave al quitarla del stack. Por defecto, se conserva. */
  readonly removalPolicy?: RemovalPolicy;
}

/**
 * Clave KMS asimétrica Ed25519 (`ECC_NIST_EDWARDS25519`) para firmar. Solo los roles indicados pueden
 * firmar (una denegación explícita para cualquier otro), y cualquiera de la cuenta puede leer la clave
 * pública.
 *
 * ```ts
 * const key = new SigningKey(this, 'LicenseKey', { alias: 'license-signing', signers: [permisosRoleArn] });
 * ```
 */
export class SigningKey extends Construct {
  readonly key: kms.Key;
  private readonly signers: string[];

  constructor(scope: Construct, id: string, props: SigningKeyProps = {}) {
    super(scope, id);
    this.signers = [...(props.signers ?? [])];
    const pendingWindow = props.pendingWindow ?? Duration.days(30);
    if (pendingWindow.toDays() < 7 || pendingWindow.toDays() > 30) throw new Error(`${this.node.path}: \`pendingWindow\` va de 7 a 30 días.`);
    const stack = Stack.of(this);

    this.key = new kms.Key(this, 'Key', {
      keySpec: kms.KeySpec.ECC_NIST_EDWARDS25519,
      keyUsage: kms.KeyUsage.SIGN_VERIFY,
      description: props.description ?? 'Clave de firma Ed25519',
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
            // Sin firmantes, solo el usuario raíz de la cuenta (que lo puede todo de todos modos).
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
   * Permiso para firmar. Si el rol está en el mismo stack que la clave, se añade a los firmantes; si
   * no, tiene que estar en `signers` (si no, la denegación de la clave se lo impide).
   */
  grantSign(grantee: iam.IGrantable): iam.Grant {
    const principal = grantee.grantPrincipal;
    if (principal instanceof iam.Role && Stack.of(principal) === Stack.of(this)) {
      this.signers.push(principal.roleArn);
    } else {
      Annotations.of(this).addInfo(`${principal}: el rol solo podrá firmar si su ARN está en \`signers\`.`);
    }
    return iam.Grant.addToPrincipal({ grantee, actions: ['kms:Sign'], resourceArns: [this.key.keyArn] });
  }

  /** Permiso para leer la clave pública (cualquiera de la cuenta ya puede: esto lo deja explícito en su rol). */
  grantPublicKey(grantee: iam.IGrantable): iam.Grant {
    return iam.Grant.addToPrincipal({ grantee, actions: ['kms:GetPublicKey', 'kms:DescribeKey'], resourceArns: [this.key.keyArn] });
  }
}
