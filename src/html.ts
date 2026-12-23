import { selectAll } from 'css-select';
import { innerText, textContent } from 'domutils';
import { parse } from 'parse5';
import { adapter, type Htmlparser2TreeAdapterMap } from 'parse5-htmlparser2-tree-adapter';

type ParentNode = Htmlparser2TreeAdapterMap['parentNode'];
export type Element = Htmlparser2TreeAdapterMap['element'];

/** A scraped page, parsed the way a browser reads it: unclosed cells and all. */
export const parsePage = (html: string): ParentNode => parse(html, { treeAdapter: adapter });

/** The elements inside `root` that match a CSS selector, in page order. */
export const findAll = (root: ParentNode, selector: string): Element[] =>
  selectAll<Htmlparser2TreeAdapterMap['node'], Element>(selector, root);

/** All the text inside an element; '' when there is no element. */
export const textOf = (el?: Element): string => (el ? textContent(el) : '');

/** The same without what is inside scripts, styles or templates. */
export const visibleTextOf = (el?: Element): string => (el ? innerText(el) : '');
