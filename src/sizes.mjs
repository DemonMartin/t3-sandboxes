/** Resource presets a sandbox can be given. The first three ship by default; "low" is the default. */
export const defaultSizes = Object.freeze([
  Object.freeze({ id: "low", cpus: 4, memoryGb: 16 }),
  Object.freeze({ id: "medium", cpus: 8, memoryGb: 32 }),
  Object.freeze({ id: "high", cpus: 16, memoryGb: 48 }),
]);
export function sizeEntry(input) {
  const id = String(input.id ?? "")
    .trim()
    .toLowerCase();
  const cpus = Number(input.cpus);
  // The picker's form names the field `memory-gb`, the settings page `memoryGb`.
  const memoryGb = Number(input.memoryGb ?? input["memory-gb"]);
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(id))
    throw new Error("A size needs a short name (letters, digits, dashes)");
  if (!Number.isFinite(cpus) || cpus < 0.5 || cpus > 512)
    throw new Error("CPU cores must be between 0.5 and 512");
  if (!Number.isFinite(memoryGb) || memoryGb < 1 || memoryGb > 4096)
    throw new Error("Memory must be between 1 and 4096 GB");
  return { id, cpus, memoryGb };
}
export const sizeName = (size) => `${size.id[0].toUpperCase()}${size.id.slice(1)}`;
export const sizeSpecs = (size) => `${size.cpus} cores · ${size.memoryGb} GB`;
export const sizeLabel = (size) => `${sizeName(size)} · ${sizeSpecs(size)}`;
/** Sizes as a picker's choices: the name, the specs beside it, and how to add another. */
export const sizeChoices = (sizes) => ({
  choices: sizes.map((size) => ({
    label: sizeName(size),
    description: sizeSpecs(size),
    value: size.id,
    edit: { id: size.id, cpus: size.cpus, "memory-gb": size.memoryGb },
    // The controller refuses the default and sizes in use, and says why.
    removable: true,
  })),
  create: {
    label: "New size",
    command: "size-save",
    fields: [
      { name: "id", label: "Name", kind: "text" },
      { name: "cpus", label: "CPU cores", kind: "number", value: 8 },
      { name: "memory-gb", label: "Memory (GB)", kind: "number", value: 32 },
    ],
    input: {},
    remove: "size-delete",
    reorder: "size-order",
  },
});
