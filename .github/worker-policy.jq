# The caller supplies the pinned Shared CI revision. The release that is promoted now was qualified by the
# previous pin, and promote verifies it first; drop an entry here once a release at the newer pin is promoted.
def pins: [$ci, "86e0e8481190152d1a86213836418253103d5b5a"];
{
  qualifiers: {"sphr2k/ci/.github/workflows/qualify-continuous.yml": pins},
  components: (
    ["bring", "dhl", "gmail-filters", "imtakt", "nextbike", "offers", "offers-python", "pocket-casts", "skills"]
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
