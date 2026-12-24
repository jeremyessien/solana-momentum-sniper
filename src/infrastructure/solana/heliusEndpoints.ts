export type RpcEndpoints = { readonly http: string; readonly ws: string };

export const heliusEndpoints = (apiKey: string): RpcEndpoints => ({
  http: `https://mainnet.helius-rpc.com/?api-key=${apiKey}`,
  ws: `wss://mainnet.helius-rpc.com/?api-key=${apiKey}`,
});

export const redactApiKey = (text: string): string =>
  text.replace(/(api-key(?:=|%3D))[^&\s"']+/gi, '$1REDACTED');
