# The caller supplies the component names (every managed Worker in config/build.yaml)
# and the pinned Shared CI revision. When it moves, list the previous pin as well for one
# release: promote verifies the currently promoted release first.
def pins: [$ci, "18233fbd89e151e6567efc6b57c570d433aec9fd", "328338ac247ba34651012fcd11cf3506497eda05", "603a447ca4be4bd7c7bf14a5596e0ea55b749af2", "3e5f3fcc87e2c87bf1fa37f753b3d5c3006bbb66"];
{
  qualifiers: {"sphr2k/ci/.github/workflows/qualify-continuous.yml": pins},
  components: ((
    $names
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
  ) + (if $include_image then {
    "yt-dlp-image": {
      kind: "image",
      vulnerabilityScan: "off",
      repository: "ghcr.io/sphr2k/mcp/yt-dlp-image",
      builders: {"sphr2k/ci/.github/workflows/docker-oci.yml": [$ci, "18233fbd89e151e6567efc6b57c570d433aec9fd", "328338ac247ba34651012fcd11cf3506497eda05"]},
      platforms: ["linux/amd64"],
      buildTests: ["smoke-linux-amd64"],
      qualificationTests: ["image-inventory"],
      reuseTests: []
    }
  } else {} end))
}
