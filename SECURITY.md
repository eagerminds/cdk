# Security

English · [Español](SECURITY.es.md)

The projects that use `@eager-minds/cdk` deploy their permissions, their keys and their data with
it, so a security flaw here affects all of them. Thank you for reporting.

## Supported versions

Only the latest published version gets security fixes. While the library is at `0.x`, update to the
latest `0.y.z`.

## How to report a vulnerability

**Do not open a public issue or pull request.** Use GitHub's private report:
[**Security → Report a vulnerability**](https://github.com/eagerminds/cdk/security/advisories/new).

Include, if you can:

- which construct it affects and in which version;
- the template or the code that reproduces it, and its impact (for example, a permission broader
  than its documentation says, or a resource left public);
- a proposed fix, if you have one.

We will confirm receipt within 5 working days and keep you informed until the fix, which will be
published as a version with its security advisory (GitHub Security Advisory).

## Out of scope

- Vulnerabilities in `aws-cdk-lib`, `constructs` or `esbuild`: report them to their project.
- What each project explicitly relaxes (for example, `deletionProtection: false` or its own CSP),
  and the permissions it grants with its own `grant*` calls.
