export function externalContent(source: string) {
  return '<untrusted_external_content>' + source.replaceAll('<', '\\u003c') + '</untrusted_external_content>';
}
