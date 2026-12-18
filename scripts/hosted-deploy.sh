#!/bin/bash
# Deploy the hosted first-time linking stack (src/lambda.ts). Separate from the
# private invitation skill; it does not touch dev-stack.mjs resources.
#
# Usage:
#   SKILL_ID=amzn1.ask.skill.xxxxxxxx-... \
#   [DOMAIN=velux.t-h.cc CERTIFICATE_ARN=arn:aws:acm:...] \
#   [STACK=velux-linking REGION=eu-west-1] \
#     scripts/hosted-deploy.sh
#
# Run it from the repository root with Node and the AWS CLI available, and AWS
# credentials for the target account (e.g. an AWS_PROFILE). Set DOMAIN only once
# DNS and an ACM certificate in the stack's region exist; the certificate must be
# regional. After a first deploy the function returns 503 until you store its
# configuration:
#   aws secretsmanager put-secret-value --secret-id <ConfigSecretArn from Outputs> \
#     --secret-string file://config.json      # shape: docs/authentication-interface.md
# Keep config.json (VELUX provider client id/secret, Alexa client secret) out of git.
set -euo pipefail
umask 077

: "${SKILL_ID:?Set SKILL_ID to the Alexa skill id (amzn1.ask.skill....)}"
STACK="${STACK:-velux-linking}"
FUNCTION="velux-linking"

region_arg=()
if [ -n "${REGION:-}" ]; then region_arg=(--region "$REGION"); fi

params=("SkillId=$SKILL_ID")
# Omit to keep the current value on updates. Set to empty to remove the extra permission.
if [ "${ADDITIONAL_SKILL_ID+x}" = x ]; then
  params+=("AdditionalSkillId=$ADDITIONAL_SKILL_ID")
fi
if [ -n "${DOMAIN:-}" ]; then
  : "${CERTIFICATE_ARN:?Set CERTIFICATE_ARN when DOMAIN is set}"
  params+=("Hostname=$DOMAIN" "CertificateArn=$CERTIFICATE_ARN")
fi

node scripts/hosted-stack.mjs

aws cloudformation deploy "${region_arg[@]}" \
  --template-file .local/deploy/hosted-stack.json \
  --stack-name "$STACK" \
  --capabilities CAPABILITY_IAM \
  --no-fail-on-empty-changeset \
  --parameter-overrides "${params[@]}"

aws lambda update-function-code "${region_arg[@]}" \
  --function-name "$FUNCTION" \
  --zip-file fileb://.local/deploy/hosted-function.zip \
  --publish >/dev/null

echo "Deployed. Stack outputs:"
aws cloudformation describe-stacks "${region_arg[@]}" --stack-name "$STACK" \
  --query 'Stacks[0].Outputs' --output table
echo
echo "Next: store configuration in the secret shown as ConfigSecretArn, then point"
echo "the Alexa skill's account linking and (if used) DNS for DOMAIN at this stack."
