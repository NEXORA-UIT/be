export type ExtractedWikiLinkTokens = {
  pageSlugs: string[];
  cardKeys: string[];
  prUrls: string[];
};

const FENCED_CODE_BLOCK_REGEX = /```[\s\S]*?```/g;
const WIKI_PAGE_LINK_REGEX = /\[\[([a-zA-Z0-9_-]+)\]\]/g;
const CARD_KEY_LINK_REGEX = /#([A-Z][A-Z0-9]*-\d+)/g;
const GITHUB_PR_URL_REGEX = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g;

/**
 * Extracts unique wiki page slugs (`[[slug]]`), card keys (`#CARD-001`, `#NEX-12`),
 * and GitHub PR URLs from markdown while ignoring matches inside fenced code blocks.
 */
export function extractWikiLinkTokens(contentMarkdown: string): ExtractedWikiLinkTokens {
  if (!contentMarkdown) {
    return { pageSlugs: [], cardKeys: [], prUrls: [] };
  }

  const sanitized = contentMarkdown.replace(FENCED_CODE_BLOCK_REGEX, '');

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
