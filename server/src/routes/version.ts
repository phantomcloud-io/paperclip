import { Router } from "express";
import { getRunningGitInfo } from "../server-info.js";
import { serverVersion } from "../version.js";

/**
 * Public, unredacted running-version surface.
 *
 * Unlike /health (which redacts serverInfo for anonymous callers in
 * authenticated deployments), this route always reports the commit the running
 * process was built from. A commit SHA is not a secret, and making the running
 * artifact's version queryable is a founder invariant: a "published artifact"
 * must never be mistaken for "deployed runtime". The deploy pipeline reads
 * `git.fullSha` here to verify the live server equals the SHA it shipped.
 *
 * In production the SHA comes from PAPERCLIP_GIT_SHA (baked into the image by
 * the Dockerfile at build time), because the image has no .git checkout.
 */
export function versionRoutes() {
  const router = Router();

  router.get("/", (_req, res) => {
    const { git, source } = getRunningGitInfo();
    res.json({
      status: "ok",
      version: serverVersion,
      source,
      git,
    });
  });

  return router;
}
