# Glossary

English · [Español](glossary.es.md)

The words that come up when working with `@eager-minds/cdk`, explained without jargon.

## The general ideas

**Infrastructure as code (IaC).** Describing in files what an application needs in the cloud
(servers, databases, domains, permissions…) instead of creating it by hand in a console. A tool reads
those files and creates or updates whatever is missing. That way every environment is the same as
the others, changes are reviewed before they are applied and you always know what there is and why.

**AWS CDK.** AWS's tool to do infrastructure as code with a programming language (here,
TypeScript). It turns the code into CloudFormation templates and deploys them.

**CloudFormation.** The AWS service that creates the resources from a template and that, if
something fails halfway, undoes the changes. CDK uses it underneath: you normally do not need to
touch it.

**Construct.** A CDK building block that creates, together and well configured, the resources of a
need. `StaticSite`, for example, creates the CloudFront distribution, its security headers, its
certificate and the upload of the website. The pieces of `@eager-minds/cdk` are constructs.

**Stack.** A group of resources deployed together. A project usually has one with what stores data,
which is kept, and others with what can be created again (functions, routes, the website).

**Environment.** A complete copy of the application: `dev` to test, `prod` for the users. Usually
there is one AWS account per environment, so a mistake in testing does not affect production. A test
environment is *disposable*: it is deleted entirely, data included. One with real data is protected
so it is not lost by mistake.

**Account and region.** The AWS account (a 12-digit number) is where the resources are created and
paid for. The region is the place in the world where they are, for example `eu-west-1` (Ireland).

**Circular reference.** When stack A needs something from B and B something from A: CloudFormation
does not know which one to create first and deploys neither. The constructs are designed so that the
stacks that can be created again point to the data stack and never the other way round.

## The commands

**Synthesize (`cdk synth`).** Turning the code into templates, without connecting to AWS. If
something is badly configured, it fails here, with a message that says what is missing.

**Prepare the account (`cdk bootstrap`).** Creating, once per account and region, what CDK needs to
deploy: a bucket to upload the code to and some roles.

**Deploy (`cdk deploy`).** Creating or updating in AWS what the templates say.

**See the changes (`cdk diff`).** Comparing what is in AWS with what would be deployed, without
changing anything.

**Delete (`cdk destroy`).** Deleting an environment's stacks from AWS. In a disposable one nothing is
left; in a protected one, what stores data is kept.

## The AWS services the constructs use

**S3.** File storage, organized in *buckets*. It holds the website and the files the application
uploads.

**CloudFront.** A content delivery network: it serves the website from servers close to each
visitor, with HTTPS and caching.

**API Gateway.** The front door of the API: it receives the HTTP requests and passes them to the
functions.

**Lambda.** Runs code with no servers to maintain: only when a request or a message arrives, and you
pay for what you use.

**DynamoDB.** A serverless database, to store the application's data.

**SQS (queues).** A message queue: one service leaves work and another processes it at its own
pace. If something fails, the message is retried and, in the end, set aside (the *DLQ*) to be
reviewed.

**EventBridge (events).** A bus through which services announce what happens ("order created") and
others subscribe to what interests them, without knowing each other.

**Cognito.** Sign-in for people: sign-up, passwords, Google, Apple, passkeys and second factor.

**SES.** Sending mail from your own domain. The SES **contact list** stores who can be written to
and about which topics: if someone unsubscribes from a topic, SES does not send them mail on that
topic again.

**Route 53.** AWS's DNS: it says which service each address goes to (`www.example.com`).

**ACM (certificates).** The HTTPS certificates of the domains. CloudFront requires them in the
`us-east-1` region, wherever the rest is.

**KMS.** Keys to encrypt and sign, which never leave AWS.

**CloudWatch and SNS (alarms).** CloudWatch measures (errors, response times…) and raises an alarm
when something goes over a limit; SNS sends it by email.

**CloudTrail.** The record of everything done in an AWS account: who called which service, when and
from where. It is used for auditing and so that other services react to those calls.
`AccountTrail` turns it on in an account that does not have it yet; in an organization, whoever
manages the accounts usually has it on already.

**AppConfig.** Configuration that changes without deploying (a catalog, some campaigns), with
rollback if something goes wrong.

## The security of a website

**HTTPS and TLS.** The encrypted connection between the browser and the website. TLS is the
protocol; the constructs require modern versions (1.2 or later).

**CSP (Content Security Policy).** A header that tells the browser which sites a website can load
scripts, images or data from. If someone manages to inject code into the page, the browser neither
runs it nor lets it send data to another site. By default, `StaticSite` only accepts what comes from
its own domain: each external service the website uses (the API, a payment provider…) has to be
added.

**CORS.** The opposite seen from the API: which websites can call it from the browser. If the website
is at `www.example.com` and the API at `api.example.com`, the API has to accept that origin.

**Origin.** The protocol and the domain of an address, without the path: `https://api.example.com`.

## The library's checks

**cdk-nag.** A tool that reviews templates against AWS's security best practices (for example, that
everything is encrypted or that permissions are not too broad). The library runs it on all its
constructs in its tests; what it flags and the library does on purpose is justified in the code.

**CDK feature flags.** Options with which CDK changes its default behaviour in new projects without
breaking old ones. The template turns on the recommended ones, and the library is tested with and
without them.
