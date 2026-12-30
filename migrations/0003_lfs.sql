-- Git LFS: off by default, switched on per repository
ALTER TABLE repos ADD COLUMN lfs_enabled INTEGER NOT NULL DEFAULT 0;

-- large files that were uploaded and verified; the bytes live in R2 under lfs/<repo_id>/<oid>
CREATE TABLE lfs_objects (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  oid TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (repo_id, oid)
);
