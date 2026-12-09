/**
 * A spec mapping's id has a hyphen (`c4-deployment`); Context Studio's identifiers are lowercase
 * letters, digits and underscores, so the bundle holds it as `c4_deployment`. The tool makes the
 * change at that boundary, both ways; the file's id, its directory, the viewer's route and the
 * manifest keep the hyphen.
 */

/** The identifier Context Studio holds a mapping under. */
export const csIdentifier = (fileId: string): string => fileId.replace(/-/g, '_');

/**
 * The file id for an identifier read from the bundle: the mapping file whose Context Studio
 * identifier it is, or the identifier as it is for a mapping Context Studio holds that has no file here.
 */
export const fileIdentifier = (identifier: string, fileIds: string[]): string =>
  fileIds.find((id) => csIdentifier(id) === identifier) ?? identifier;
