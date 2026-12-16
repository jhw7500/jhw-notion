import fs from 'node:fs';
import path from 'node:path';

const RELEASE = /^r-(?:[a-f0-9]{40}|[a-f0-9]{64})-[a-f0-9]{64}$/;

function ownedDirectory(directory) {
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid()) {
    throw new Error('unsafe runtime fixture directory: ' + directory);
  }
  return info;
}

function restoreDirectoryWriteBits(directory) {
  const info = ownedDirectory(directory);
  if ((info.mode & 0o100) === 0) {
    throw new Error('runtime fixture directory is not owner-searchable: ' + directory);
  }
  if ((info.mode & 0o200) === 0) fs.chmodSync(directory, (info.mode & 0o7777) | 0o200);
  for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
    if (entry.isDirectory()) restoreDirectoryWriteBits(path.join(directory, entry.name));
  }
}

function containedRepository(fixtureRoot, relative) {
  if (typeof relative !== 'string' || path.isAbsolute(relative) ||
      relative.split(path.sep).some(part => part === '..')) {
    throw new Error('runtime fixture repository must be relative to the fixture root');
  }
  const boundary = path.resolve(fixtureRoot);
  ownedDirectory(boundary);
  let repositoryRoot = boundary;
  for (const part of relative.split(path.sep).filter(part => part !== '' && part !== '.')) {
    repositoryRoot = path.join(repositoryRoot, part);
    ownedDirectory(repositoryRoot);
  }
  return repositoryRoot;
}

export function makeRuntimeFixtureRemovable(fixtureRoot, {repositories = ['.']} = {}) {
  ownedDirectory(fixtureRoot);
  for (const relative of repositories) {
    const repositoryRoot = containedRepository(fixtureRoot, relative);
    const runtime = path.join(repositoryRoot, '.jhw-runtime');
    const releases = path.join(runtime, 'releases');
    let releaseEntries;
    try {
      const runtimeInfo = fs.lstatSync(runtime);
      if (runtimeInfo.isSymbolicLink()) continue;
      ownedDirectory(runtime);
      const releasesInfo = fs.lstatSync(releases);
      if (releasesInfo.isSymbolicLink()) continue;
      ownedDirectory(releases);
      releaseEntries = fs.readdirSync(releases, {withFileTypes: true});
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of releaseEntries) {
      if (!RELEASE.test(entry.name) || !entry.isDirectory()) continue;
      const release = path.join(releases, entry.name);
      ownedDirectory(release);
      const skills = path.join(release, 'skills');
      try {
        const skillsInfo = fs.lstatSync(skills);
        if (skillsInfo.isSymbolicLink()) continue;
        restoreDirectoryWriteBits(skills);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
}

export function removeRuntimeFixture(fixtureRoot, options) {
  makeRuntimeFixtureRemovable(fixtureRoot, options);
  fs.rmSync(fixtureRoot, {recursive: true, force: true});
}
