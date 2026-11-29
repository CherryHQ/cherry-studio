# Attaching Images and Videos

`gh issue create --attach <file>` (gh 2.99+) uploads each file and puts it into the issue body.
`gh issue create --help` has the flag syntax.

## Check Every File First

**An upload cannot be taken back.** It is public as soon as it finishes, gh has no way to delete
it, and removing its reference from the body leaves the file at its public URL. Editing the issue
afterwards does not undo what a screenshot shows. Look at every image yourself before uploading,
and ask the user to confirm what each video shows. Look for local context: user names, home-directory paths,
conversation or topic titles, browser tabs, other windows, API keys, email addresses. Crop or
recapture a file that shows any of it, or ask the user.

In the Step 4 preview, list each attachment's path with one line on what it shows.

## Place Files in the Body

Embed each image where it belongs in the template's section order, and pass the same file with
`--attach`:

```markdown
![Settings page after saving an empty API key](<absolute_path>/settings-error.png)
```

```bash
gh issue create --title "<title>" --body-file "$issue_body_file" \
  --attach "<absolute_path>/settings-error.png"
```

Write the same absolute path in both places. gh pairs a reference with its file by absolute path,
resolving a relative path against the directory gh runs in, not the body file's directory. A
reference that does not pair stays a broken local path, and its file is appended to the end of the
body instead.

## Read the Outcome

Whether an issue URL reached stdout decides the next step:

- **Non-zero exit, no URL**: no issue was created, so retrying is safe.
  `unknown flag: --attach` means gh is older than 2.99: ask the user to upgrade gh, or go on
  without attachments. `attaching files requires write access to the repository` means the account
  lacks `WRITE`, `MAINTAIN`, or `ADMIN` permission: go on without attachments. To go on without
  them, remove the image references from the body, create the issue without `--attach`, and tell
  the user to drag the files into the issue on GitHub.
- **Non-zero exit, URL printed**: the issue exists, but uploads stopped at the first failure and
  the remaining references are still local paths. Repair that same issue instead of running
  `gh issue create` again, which would file a duplicate. Pass every file again, since the body
  file still holds the local paths:

  ```bash
  gh issue edit "<issue_url>" --body-file "$issue_body_file" --attach "<file_1>" --attach "<file_2>"
  ```
