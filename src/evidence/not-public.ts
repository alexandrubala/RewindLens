/** Forms of things that have no place in anything public, whatever report they come from. */
export const NOT_PUBLIC: readonly (readonly [what: string, form: RegExp])[] = [
  ["an IPv4 address", /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/],
  ["an IPv6 address", /(?<![0-9a-z:])(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}(?![0-9a-z:])/i],
  ["a path on somebody's computer", /\/(?:Users|home|root|private|var|tmp)\/|[A-Z]:\\/],
  ["the id of a machine, a disk, a point or a network", /\b(?:mch|dsk|pnt|net|vm|snap|img)_[0-9a-z]{6,}/i],
  ["a UUID", /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
  ["a label of a cluster's resources", /\bforklab-(?:run|smoke|bench|net|disk|point)/i],
  ["an email address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/],
  ["something that looks like a token", /\b(?:Bearer\s+\S{8,}|(?:sk|ghp|gho|github_pat|xox[abp]|AKIA|vtx|virtax)[-_][A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{16,})|BEGIN [A-Z ]*PRIVATE KEY/],
  ["the address of the cluster", /VIRTAX_(?:API|TOKEN|KEY)|apiSha256/],
];
