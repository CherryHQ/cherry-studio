# Cherry Studio Contributor Guide

English | [中文](CONTRIBUTING.zh.md)

Welcome to the Cherry Studio contributor community! We are committed to making Cherry Studio a project that provides long-term value and hope to invite more developers to join us. Whether you are an experienced developer or a beginner just starting out, your contributions will help us better serve users and improve software quality.

## How to Contribute

Here are several ways you can participate:

1.  **Contribute Code**: Help us develop new features or optimize existing code. Please ensure your code adheres to our coding standards and passes all tests.

2.  **Fix Bugs**: If you find a bug, you are welcome to submit a fix. Please confirm the issue is resolved before submitting and include relevant tests.

3.  **Maintain Issues**: Help us manage issues on GitHub by assisting with tagging, classifying, and resolving problems.

4.  **Product Design**: Participate in product design discussions to help us improve user experience and interface design.

5.  **Write Documentation**: Help us improve the user manual, API documentation, and developer guides.

6.  **Community Maintenance**: Participate in community discussions, help answer user questions, and promote community activity.

7.  **Promote Usage**: Promote Cherry Studio through blogs, social media, and other channels to attract more users and developers.

## Before You Start

Please make sure you have read the [Code of Conduct](CODE_OF_CONDUCT.md) and the [LICENSE](LICENSE).

## Setting Up Your Development Environment

Please refer to the [Developer Guide](docs/dev/contrib/development.md) for instructions on setting up your local development environment, including prerequisites, installation steps, and available commands.

For a comprehensive overview of the project architecture, tech stack, conventions, and available commands, see [`CLAUDE.md`](CLAUDE.md).

## Getting Started

To help you get familiar with the codebase, we recommend tackling issues tagged with one or more of the following labels: [good first issue](https://github.com/CherryHQ/cherry-studio/labels/good%20first%20issue), [help wanted](https://github.com/CherryHQ/cherry-studio/labels/help%20wanted), or [bug](https://github.com/CherryHQ/cherry-studio/labels/bug). Any help is welcome.

### Testing

Features without tests are considered non-existent. To ensure code is truly effective, relevant processes should be covered by unit tests and functional tests. Therefore, when considering contributions, please also consider testability. All tests can be run locally without dependency on CI. Please refer to the "Testing" section in the [Developer Guide](docs/dev/contrib/development.md).

### Automated Testing for Pull Requests

For same-repository PRs outside `release/*`, run `pnpm check --pr-tests --base origin/main` from a clean, committed checkout before opening the PR and after each update. Fetch the target first and substitute the actual parent branch for stacked PRs. This command runs affected tests locally for [eligible renderer changes](scripts/validation/README.md#ci). Other changes follow the standard validation plan. Record the head, merge base, command, results and coverage gaps in Verification. Fix failures before submission. If no tests match, record a focused manual check.

### Consider Opening Your Pull Request as a Draft

Not all pull requests are ready for review when created. This might be because the author wants to start a discussion, they are not entirely sure if the changes are heading in the right direction, or the changes are not yet complete. Please consider creating these PRs as [draft pull requests](https://github.blog/2019-02-14-introducing-draft-pull-requests/). Draft PRs are skipped by CI, thus saving CI resources. This also means reviewers will not be automatically assigned, and the community will understand that this PR is not yet ready for review.
Reviewers will be assigned after you mark the draft pull request as ready for review.

### Contributor Compliance with Project Terms

We require every contributor to certify that they have the right to legally contribute to our project. Contributors express this by consciously signing their commits, thereby indicating their compliance with the [LICENSE](LICENSE).
A signed commit is one where the commit message includes the following:

```
Signed-off-by: Your Name <your.email@example.com>
```

You can generate a signed commit using the following command [git commit --signoff](https://git-scm.com/docs/git-commit#Documentation/git-commit.txt---signoff):

```
git commit --signoff -m "Your commit message"
```

### Getting Code Reviewed/Merged

If maintainers find a problem during review, they will push a fix directly to your PR branch.

Maintainers are here to help you implement your use case within a reasonable timeframe. They will do their best to review your code and provide constructive feedback promptly. However, if you get stuck during the review process or feel your Pull Request is not receiving the attention it deserves, please contact us via comments in the Issue or through the [Community](README.md#-community).

### Participating in the Test Plan

The Test Plan aims to provide users with a more stable application experience and faster iteration speed. For details, please refer to the [Test Plan](docs/dev/contrib/test-plan.md).

### Other Suggestions

- **Contact Developers**: Before submitting a PR, you can contact the developers first to discuss or get help.

## Important Contribution Guidelines & Focus Areas

Please review the following critical information before submitting your Pull Request:

### Branch Strategy

`main` is the default branch for active development — submit features, refactors, optimizations, and fixes here.


## Contact Us

If you have any questions or suggestions, feel free to contact us through the following ways:

- WeChat: kangfenmao
- [GitHub Issues](https://github.com/CherryHQ/cherry-studio/issues)

Thank you for your support and contributions! We look forward to working with you to make Cherry Studio a better product.
