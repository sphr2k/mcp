target "image" {
  context    = "workers/yt-dlp"
  dockerfile = "Dockerfile"
  platforms  = ["linux/amd64"]
}
