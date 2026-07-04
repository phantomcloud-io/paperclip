import {
  awsSecretsManagerProvider,
  canLoadAwsSecretsManagerConfig,
} from "./aws-secrets-manager-provider.js";
import { localEncryptedProvider } from "./local-encrypted-provider.js";
import {
  awsSecretsManagerProvider as awsSecretsManagerStubProvider,
  gcpSecretManagerProvider,
  vaultProvider,
} from "./external-stub-providers.js";
import type {
  SecretProviderHealthCheck,
  SecretProviderModule,
} from "./types.js";
import type { SecretProviderDescriptor, SecretProvider } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";

const staticProviders = new Map<SecretProvider, SecretProviderModule>([
  ["local_encrypted", localEncryptedProvider],
  ["gcp_secret_manager", gcpSecretManagerProvider],
  ["vault", vaultProvider],
]);

const providerIds: SecretProvider[] = [
  "local_encrypted",
  "aws_secrets_manager",
  "gcp_secret_manager",
  "vault",
];

function getAwsProviderModule(): SecretProviderModule {
  return canLoadAwsSecretsManagerConfig()
    ? awsSecretsManagerProvider
    : awsSecretsManagerStubProvider;
}

export function getSecretProvider(id: SecretProvider): SecretProviderModule {
  if (id === "aws_secrets_manager") {
    return getAwsProviderModule();
  }
  const provider = staticProviders.get(id);
  if (!provider) {
    throw unprocessable(`Unsupported secret provider: ${id}`);
  }
  return provider;
}

export function listSecretProviders(): SecretProviderDescriptor[] {
  return providerIds.map((id) => getSecretProvider(id).descriptor());
}

export async function checkSecretProviders(): Promise<SecretProviderHealthCheck[]> {
  return Promise.all(providerIds.map((id) => getSecretProvider(id).healthCheck()));
}
