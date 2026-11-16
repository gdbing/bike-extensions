import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import type { Nodes, PhrasingContent, Root, RootContent } from 'mdast'

interface TextRun { value: string; formatting: string[] }

function textRuns(nodes: PhrasingContent[], formatting: string[] = []): TextRun[] {
  const runs: TextRun[] = []
  for (const node of nodes) {
    if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'break' || node.type === 'html') {
      runs.push({
        value: node.type === 'break' ? '\n' : node.value,
        formatting: [...formatting, ...(node.type === 'text' ? [] : [node.type])].sort()
      })
    } else if (node.type === 'image') {
      runs.push({ value: JSON.stringify([node.url, node.alt ?? '', node.title ?? null]), formatting: [...formatting, 'image'].sort() })
    } else if ('children' in node) {
      const mark = node.type === 'link' ? JSON.stringify(['link', node.url, node.title ?? null]) : node.type
      runs.push(...textRuns(node.children, [...new Set([...formatting, mark])]))
    } else if (node.type === 'footnoteReference') {
      runs.push({ value: `[^${node.label ?? node.identifier}]`, formatting: [...formatting, 'html'].sort() })
    } else {
      runs.push({ value: JSON.stringify(node), formatting: [...formatting, node.type].sort() })
    }
  }
  const merged: TextRun[] = []
  for (const run of runs) {
    if (!run.value) continue
    const previous = merged.at(-1)
    if (previous && JSON.stringify(previous.formatting) === JSON.stringify(run.formatting)) previous.value += run.value
    else merged.push(run)
  }
  return merged
}

function semanticContent(node: Nodes): unknown {
  switch (node.type) {
    case 'paragraph': case 'heading':
      return [node.type, node.type === 'heading' ? node.depth : null, textRuns(node.children)]
    case 'code': return [node.type, node.value, node.lang ?? null, node.meta ?? null]
    case 'html': return [node.type, node.value.trim()]
    case 'list': return [node.type, node.ordered ?? false, node.ordered ? node.start ?? 1 : null, node.children.map(semanticContent)]
    case 'listItem': return [node.type, node.checked ?? null, blocks(node.children).map(semanticContent)]
    case 'root': case 'blockquote': return [node.type, blocks(node.children).filter(child =>
      child.type !== 'paragraph' || textRuns(child.children).some(run => run.value.trim())
    ).map(semanticContent)]
    case 'thematicBreak': return [node.type]
    default: return [node.type]
  }
}

/** Literal Markdown kept in an HTML node (tables, footnotes) compares as what it parses to. */
function blocks(children: RootContent[]): RootContent[] {
  return children.flatMap(child => child.type === 'html'
    ? fromMarkdown(child.value, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }).children
    : [child])
}

/** Detect serializer edge cases that would turn rich text into different Markdown content. */
export function validateMarkdownOutput(expected: Root, markdown: string): boolean {
  const actual = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })
  return JSON.stringify(semanticContent(expected)) === JSON.stringify(semanticContent(actual))
}
