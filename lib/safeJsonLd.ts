/**
 * Serializes JSON-LD safely for inline `<script type="application/ld+json">` tags
 * by escaping `<`, `>`, `&`, and Unicode line/paragraph separators so embedded strings
 * cannot break out with `</script>` or `<!--`.
 */
export function safeJsonLd(value: unknown): string {
  const json = JSON.stringify(value) ?? 'null';
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}
