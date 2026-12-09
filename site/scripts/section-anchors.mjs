// Both editions use the same heading fragment so a language switch keeps the reader at the step.
export function sectionAnchors() {
  return (tree, file) => {
    tree.children = tree.children.filter((node, i, siblings) => {
      const raw = String(file.value).slice(node.position.start.offset, node.position.end.offset);
      const id = /^<span id="(step-[a-z-]+)"><\/span>$/.exec(raw)?.[1];
      const heading = siblings[i + 1];
      if (!id || heading?.type !== 'heading') return true;
      heading.data ??= {};
      heading.data.hProperties = { ...heading.data.hProperties, id };
      return false;
    });
  };
}
