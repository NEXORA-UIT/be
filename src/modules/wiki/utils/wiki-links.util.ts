export type ExtractedWikiLinkTokens = {
  pageSlugs: string[];
  cardKeys: string[];
  prUrls: string[];
};

const WIKI_PAGE_LINK_REGEX = /\[\[([a-zA-Z0-9_-]+)\]\]/g;
const CARD_KEY_LINK_REGEX = /(?<![A-Za-z0-9_/#])#([A-Z][A-Z0-9]*-\d+)/g;
const GITHUB_PR_URL_REGEX = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g;

function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  let fence: { marker: '`' | '~'; length: number } | undefined;
  return lines.map((line) => {
    const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (!fence) {
      if (match?.[1]) fence = { marker: match[1][0] as '`' | '~', length: match[1].length };
      return fence ? '' : line;
    }
    if (match?.[1] && match[1][0] === fence.marker && match[1].length >= fence.length && /^ {0,3}[`~]+[ \t]*$/.test(line)) {
      fence = undefined;
    }
    return '';
  }).join('\n');
}

/**
 * Extracts unique wiki page slugs (`[[slug]]`), card keys (`#CARD-001`, `#NEX-12`),
 * and GitHub PR URLs from markdown while ignoring matches inside fenced code blocks.
 */
export function extractWikiLinkTokens(contentMarkdown: string): ExtractedWikiLinkTokens {
  if (!contentMarkdown) {
    return { pageSlugs: [], cardKeys: [], prUrls: [] };
  }

  const sanitized = stripFencedCodeBlocks(contentMarkdown);

  const pageSlugs = new Set<string>();
  for (const match of sanitized.matchAll(WIKI_PAGE_LINK_REGEX)) {
    const slug = match[1]?.trim().toLowerCase();
    if (slug) pageSlugs.add(slug);
  }

  const cardKeys = new Set<string>();
  for (const match of sanitized.matchAll(CARD_KEY_LINK_REGEX)) {
    const key = match[1]?.trim().toUpperCase();
    if (key) cardKeys.add(key);
  }

  const prUrls = new Set<string>();
  for (const match of sanitized.matchAll(GITHUB_PR_URL_REGEX)) {
    const url = match[0]?.trim();
    if (url) prUrls.add(url);
  }

  return {
    pageSlugs: Array.from(pageSlugs),
    cardKeys: Array.from(cardKeys),
    prUrls: Array.from(prUrls),
  };
}
