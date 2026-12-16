import { InsecureTokenEndpointError, IssuerMismatchError } from "@modelcontextprotocol/client";

/**
 * Words the OAuth failures that only a config or server-side change can fix.
 * Returns undefined for every other error.
 */
export function explainOAuthConfigError(serverName: string, err: unknown): Error | undefined {
  const prefix = `Server "${serverName}" auth failed`;
  if (err instanceof IssuerMismatchError && err.kind === "metadata") {
    return new Error(
      `${prefix}: the authorization server metadata names issuer ${JSON.stringify(err.received)}, but it was fetched for ${JSON.stringify(err.expected)}. If you trust this server, set "skipIssuerMetadataValidation": true in its config entry.`,
      { cause: err },
    );
  }
  if (err instanceof InsecureTokenEndpointError) {
    return new Error(
      `${prefix}: the token endpoint ${JSON.stringify(err.tokenEndpoint)} is plain HTTP. mcx only sends credentials over https or to a loopback host; the authorization server has to serve that endpoint over https.`,
      { cause: err },
    );
  }
  return undefined;
}
