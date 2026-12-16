# The caller supplies the pinned Shared CI revision. When it moves, list the previous pin as well for one
# release: promote verifies the currently promoted release first.
def pins: [$ci];
{
  qualifiers: {"sphr2k/ci/.github/workflows/qualify-continuous.yml": pins},
  components: (
    ["bring", "dhl", "gmail-filters", "imtakt-plus", "nextbike", "offers", "offers-python", "pocket-casts", "skills"]
    | map({key: ., value: {
        kind: "oci",
        vulnerabilityScan: "off",
        repository: ("ghcr.io/sphr2k/mcp/" + .),
        builders: {"sphr2k/ci/.github/workflows/build-oci-packages.yml": pins},
        artifactType: "application/vnd.mcp-gateway.worker-build-output.v1",
        buildTests: ["oci-package-build"],
        qualificationTests: ["oci-inventory"],
        reuseTests: ["oci-previous-release"]
      }})
    | from_entries
  )
}
