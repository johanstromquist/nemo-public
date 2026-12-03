import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyArtifact, copyVerifiedWorkspaceFile, openVerifiedWorkspaceFile, publishWorkspaceArtifact } from "../artifacts.js";
import { AgentStore } from "../store.js";

test("classifies the supported artefact extensions and fallbacks", () => {
  assert.deepEqual(classifyArtifact("screen.svg"), { category: "image", preview: "html", mediaType: "image/svg+xml" });
  assert.equal(classifyArtifact("sound.opus").category, "audio");
  assert.equal(classifyArtifact("clip.m4v").category, "video");
  assert.equal(classifyArtifact("mesh.3mf").category, "model");
  assert.equal(classifyArtifact("mesh.3mf").preview, "model");
  assert.equal(classifyArtifact("report.pdf").preview, "pdf");
  assert.equal(classifyArtifact("notes.markdown").preview, "text");
  assert.equal(classifyArtifact("page.htm").preview, "html");
  assert.equal(classifyArtifact("data.tsv").preview, "table");
  assert.equal(classifyArtifact("source.ts").category, "text");
  assert.deepEqual(classifyArtifact("slides.pptx").preview, "download");
  assert.equal(classifyArtifact("unknown.bin").category, "other");
});

test("publishes a copied workspace file including a BOM-prefixed glTF manifest and refuses outside paths", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-artifact-"));
  const workspace = path.join(root, "workspace"); const data = path.join(root, "data");
  await mkdir(workspace);
  await writeFile(path.join(workspace, "notes.md"), "# private workspace copy\n");
  await writeFile(path.join(workspace, "mesh.bin"), Buffer.from([1, 2, 3, 4]));
  await writeFile(path.join(workspace, "scene.gltf"), `\uFEFF${JSON.stringify({ asset: { version: "2.0" }, buffers: [{ uri: "mesh.bin", byteLength: 4 }] })}`);
  await writeFile(path.join(root, "outside.txt"), "outside");
  let linked = true;
  try { await symlink(path.join(root, "outside.txt"), path.join(workspace, "escape.txt")); } catch { linked = false; }
  const store = new AgentStore(path.join(data, "nemo.sqlite"));
  const agent = store.createAgent({ id: "agent", name: "worker", provider: "claude", role: "worker", teamId: "team", workspace, providerConversationId: null, permissionProfile: "command" });
  try {
    const artifact = await publishWorkspaceArtifact(agent, "notes.md", data, store);
    assert.equal(artifact.name, "notes.md");
    assert.equal(artifact.category, "markdown");
    assert.equal(await readFile(store.getArtifact(artifact.id)!.storagePath, "utf8"), "# private workspace copy\n");
    assert.equal(store.listArtifacts().length, 1);
    assert.equal("storagePath" in store.listArtifacts()[0]!, false);
    const model = await publishWorkspaceArtifact(agent, "scene.gltf", data, store);
    const storedModel = store.getArtifact(model.id)!;
    const manifest = JSON.parse(await readFile(storedModel.storagePath, "utf8")) as { buffers: Array<{ uri: string }> };
    assert.equal(manifest.buffers[0]?.uri, "files/mesh.bin");
    assert.deepEqual(await readFile(path.join(path.dirname(storedModel.storagePath), "files", "mesh.bin")), Buffer.from([1, 2, 3, 4]));
    await assert.rejects(publishWorkspaceArtifact(agent, "../outside.txt", data, store), /inside the agent workspace/);
    await assert.rejects(publishWorkspaceArtifact(agent, "missing.txt", data, store), /ENOENT/);
    if (linked) await assert.rejects(publishWorkspaceArtifact(agent, "escape.txt", data, store), /inside the agent workspace/);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("copies the verified workspace file handle after its pathname is replaced by an outside symlink", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "nemo-artifact-race-"));
  const workspace = path.join(root, "workspace"); const outside = path.join(root, "outside.txt");
  const source = path.join(workspace, "notes.txt"); const destination = path.join(root, "published.txt");
  await mkdir(workspace);
  await writeFile(source, "validated workspace bytes");
  await writeFile(outside, "outside secret bytes");
  const verified = await openVerifiedWorkspaceFile(source, workspace);
  try {
    try {
      await rm(source);
      await symlink(outside, source);
    } catch {
      t.skip("symlink replacement is unavailable on this host"); return;
    }
    await copyVerifiedWorkspaceFile(verified.handle, destination);
    assert.equal(await readFile(destination, "utf8"), "validated workspace bytes");
    assert.equal(await readFile(source, "utf8"), "outside secret bytes");
  } finally {
    await verified.handle.close();
    await rm(root, { recursive: true, force: true });
  }
});
