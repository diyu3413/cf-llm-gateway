// Per-isolate diagnostics, not usage billing. Count public model dispatches
// at their call sites, not by inspecting the candidate/attempt array.
export const gatewayTrafficTotals = { ingress: 0, http: 0, ai: 0, skipped: 0 };
export function beginGatewayRequest() {
  gatewayTrafficTotals.ingress++;
  const counts = { http: 0, ai: 0, skipped: 0 };
  return { counts, record(key) { counts[key]++; gatewayTrafficTotals[key]++; } };
}
export function publicTrafficResponse(response, { counts }) {
  const headers = new Headers(response.headers);
  const fields = { 'X-Gateway-Upstream-HTTP-Calls': counts.http, 'X-Gateway-Workers-AI-Runs': counts.ai, 'X-Gateway-Skipped-Candidates': counts.skipped };
  for (const [name, value] of Object.entries(fields)) headers.set(name, String(value));
  headers.append('Access-Control-Expose-Headers', Object.keys(fields).join(', '));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
