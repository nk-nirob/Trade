import data from './contentPages.json'

export interface ContentSection {
  h2: string
  paragraphs: string[]
  bullets?: string[]
}

export interface ContentPageData {
  slug: string
  label: string
  title: string
  description: string
  h1: string
  intro: string
  sections: ContentSection[]
}

export const CONTENT_PAGES = data.pages as ContentPageData[]
export const CONTENT_SLUGS = CONTENT_PAGES.map((p) => p.slug)
export function contentPageBySlug(slug: string): ContentPageData | undefined {
  return CONTENT_PAGES.find((p) => p.slug === slug)
}
