import { marked } from 'marked';

// Large base64 URLs can exhaust the Markdown parser's regexp stack. Parse short,
// unique URL tokens, then restore the data before the caller sanitizes the HTML.
export function parseMaterialMarkdown(markdown: string): string {
  const images = new Map<string, string>();
  const nonce = crypto.randomUUID();
  const input = markdown.replace(/data:image\/(?:png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+/g, value => {
    const token = `tiker-embedded-${nonce}-${images.size}`;
    images.set(token, value);
    return token;
  });
  let html = marked.parse(input, { async: false });
  for (const [token, value] of images) html = html.split(token).join(value);
  return html;
}
