# The caller supplies the pinned Shared CI revision.
{
  qualifiers: {"sphr2k/ci/.github/workflows/qualify-continuous.yml": [$ci]},
  components: (
    ["bring", "dhl", "gmail-desired-rules", "gmail-filters", "nextbike", "offers", "offers-python", "pocket-casts", "skills"]
    | map({key: ., value: {
        kind: "oci",
        repository: ("ghcr.io/sphr2k/mcp/" + .),
        builders: {"sphr2k/ci/.github/workflows/build-oci-packages.yml": [$ci]},
        artifactType: "application/vnd.mcp-gateway.worker-build-output.v1",
        buildTests: ["oci-package-build"],
        qualificationTests: ["oci-inventory"],
        reuseTests: ["oci-previous-release"]
      }})
    | from_entries
  )
}
