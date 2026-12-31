// HTTP Server for Railway

import http from 'http';
import fs from 'fs';
import path from 'path';
import { URL } from 'url';
import config, { validateConfig, clearApiKeysCache } from './config.js';
import { sendEmail, sendBatch, sendTextEmail } from './email-service.js';
import {
  isDatabaseAvailable,
  saveEmail,
  saveWebhook,
  updateEmailStatus,
  saveReceivedEmail,
  updateReceivedEmail,
  getStats,
  getStatsByDomain,
  getRecentEmails,
  getReceivedEmails,
  getRecentEmailsByDomain,
  getReceivedEmailsByDomain,
  searchEmails,
  searchReceivedEmails,
  getSentDomains,
  getReceivedDomains,
  getEmailById,
  getEmailByResendId,
  getReceivedEmailById,
  getReceivedEmailByEmailId,
  getJobApplications,
  getPipelineEvents,
  getAiActivityLogs,
  savePipelineEvent,
  getHodDepartments,
  saveHodDepartment,
  deleteHodDepartment,
  getAllApiKeys,
  saveApiKey,
  getApiKeyById,
  updateApiKey,
  deleteApiKey,
  getAgents,
  getAgentByBubbleId,
  getAgentEmailAccounts,
  getAgentEmailAccountsByAgent,
  agentEmailAssignmentExists,
  createAgentEmailAccount,
  deleteAgentEmailAccount
} from './database.js';
import { getReceivedEmailWithRetry } from './resend-client.js';
import { checkAiHealth, processJobApplicationEmail } from './job-application-service.js';
import {
  enqueueSedaTaskForReceivedEmail,
  enqueueSedaTaskForReceivedEmailId,
  scanReceivedEmailsForSedaTasks,
  retrySedaTaskById,
  getSedaTasks,
  getSedaTaskById,
  getSedaTaskStats,
} from './seda-task-service.js';
import { extractEmailAddresses, extractDomainFromEmail } from './seda-email-parser.js';
import { fetchAttachments, downloadAttachment } from './resend-client.js';
import { json, parseBody } from './http-helpers.js';
import { mailboxRoutes } from './mailbox-routes.js';

// Static file serving
const MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function serveStatic(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  
  fs.readFile(filePath, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        json(res, 404, { error: 'Not found' });
      } else {
        json(res, 500, { error: 'Server error' });
      }
      return;
    }
    
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(content);
  });
}

// CORS headers
function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

// Route handlers
const routes = {
  // Health check
  'GET /health': async (req, res) => {
    json(res, 200, {
      status: 'ok',
      timestamp: new Date().toISOString(),
      env: config.NODE_ENV,
      version: process.env.npm_package_version || '1.0.0',
    });
  },

  // Pipeline event inspection
  'GET /pipeline-events': async (req, res) => {
    try {
      const events = await getPipelineEvents({
        emailId: req.query?.email_id || null,
        receivedEmailId: req.query?.received_email_id || null,
        limit: req.query?.limit,
      });
      json(res, 200, { success: true, data: events });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  // AI activity log inspection
  'GET /ai-activity-logs': async (req, res) => {
    try {
      const logs = await getAiActivityLogs({
        taskId: req.query?.task_id || req.query?.email_id || null,
        limit: req.query?.limit,
      });
      json(res, 200, { success: true, data: logs });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  // AI provider readiness and smoke test
  'GET /health/ai': async (req, res) => {
    try {
      const data = await checkAiHealth();
      json(res, 200, {
        status: 'ok',
        service: 'ai',
        timestamp: new Date().toISOString(),
        ...data,
      });
    } catch (err) {
      json(res, err.status || 503, {
        status: 'error',
        service: 'ai',
        code: err.code || 'AI_HEALTH_FAILED',
        error: err.message,
        timestamp: new Date().toISOString(),
      });
    }
  },

  // Send email
  'POST /send': async (req, res) => {
    try {
      const body = await parseBody(req);
      
      // Validate required fields
      if (!body.to || !body.subject || (!body.html && !body.text)) {
        return json(res, 400, {
          error: 'Missing required fields: to, subject, html (or text)',
        });
      }

      // Validate attachments (10MB limit)
      const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024; // 10MB
      if (body.attachments && Array.isArray(body.attachments)) {
        let totalSize = 0;
        for (const attachment of body.attachments) {
          if (attachment.content) {
            // Calculate base64 decoded size (approximate)
            const base64Length = attachment.content.length;
            const decodedSize = Math.floor(base64Length * 0.75);
            totalSize += decodedSize;
            
            if (decodedSize > MAX_ATTACHMENT_SIZE) {
              return json(res, 400, {
                error: `Attachment "${attachment.filename || 'unnamed'}" exceeds 10MB limit`,
              });
            }
          }
        }
        
        if (totalSize > MAX_ATTACHMENT_SIZE) {
          return json(res, 400, {
            error: 'Total attachment size exceeds 10MB limit',
          });
        }
      }

      // Determine domain from from_email or use provided domain
      let fromEmail = body.from;
      let domain = body.domain;
      
      if (fromEmail) {
        // Extract domain from from_email
        domain = extractDomainFromEmail(fromEmail);
      } else if (domain && config.EMAIL_DOMAINS.includes(domain)) {
        // Use provided domain with default sender
        fromEmail = config.DEFAULT_SENDERS[domain];
      } else {
        // Use primary domain default
        fromEmail = config.DEFAULT_FROM;
        domain = config.EMAIL_DOMAIN;
      }

      const result = await sendEmail({ ...body, from: fromEmail });
      
      // Save to database if available
      if (isDatabaseAvailable()) {
        await saveEmail({
          resendId: result.id,
          domain,
          from: fromEmail,
          to: body.to,
          cc: body.cc,
          bcc: body.bcc,
          subject: body.subject,
          html: body.html,
          text: body.text,
          status: 'sent',
        });
      }
      
      json(res, 200, { success: true, data: result, domain });
    } catch (err) {
      console.error('Send email error:', err);
      json(res, err.status || 500, {
        success: false,
        error: err.message,
      });
    }
  },

  // Send batch emails
  'POST /send-batch': async (req, res) => {
    try {
      const body = await parseBody(req);
      
      if (!Array.isArray(body.emails)) {
        return json(res, 400, {
          error: 'Missing required field: emails (array)',
        });
      }

      const results = await sendBatch(body.emails);
      json(res, 200, { success: true, data: results });
    } catch (err) {
      console.error('Send batch error:', err);
      json(res, err.status || 500, {
        success: false,
        error: err.message,
      });
    }
  },

  // Receive webhook (for delivery status and inbound emails)
  'POST /webhook': async (req, res) => {
    try {
      const body = await parseBody(req);
      await savePipelineEvent({
        eventName: 'webhook.received',
        emailId: body.data?.email_id || null,
        metadata: { type: body.type || null },
      });
      console.log(`📨 Webhook received: ${body.type}`, JSON.stringify(body, null, 2));
      
      // Save webhook to database
      if (isDatabaseAvailable()) {
        await saveWebhook(body);
        
        // Handle delivery status events
        if (body.type && body.data?.email_id) {
          const statusMap = {
            'email.sent': 'sent',
            'email.delivered': 'delivered',
            'email.bounced': 'bounced',
            'email.complained': 'complained',
            'email.opened': 'opened',
            'email.clicked': 'clicked',
          };
          
          if (statusMap[body.type]) {
            const updateData = {};
            if (body.type === 'email.delivered') updateData.delivered_at = new Date();
            if (body.type === 'email.opened') updateData.opened_at = new Date();
            if (body.type === 'email.clicked') updateData.clicked_at = new Date();
            
            await updateEmailStatus(body.data.email_id, statusMap[body.type], updateData);
            console.log(`✅ Updated email ${body.data.email_id} status to ${statusMap[body.type]}`);
          }
        }
        
        // Handle inbound email (someone sent TO @eternalgy.me)
        // Resend webhook structure: { type: "email.received", data: { from, to, subject, email_id, ... } }
        // Note: html/text are NOT included in webhook - must fetch via API
        if (body.type === 'email.received' && body.data) {
          const emailData = body.data;
          
          console.log('📥 Inbound email webhook:', JSON.stringify({
            from: emailData.from,
            to: emailData.to,
            subject: emailData.subject,
            emailId: emailData.email_id,
          }, null, 2));
          
          // Extract domain from "to" email address for API key selection
          const domain = extractDomainFromEmail(emailData.to);
          
          // Save initial record (without html/text)
          const saved = await saveReceivedEmail({
            emailId: emailData.email_id,
            messageId: emailData.message_id,
            domain,
            from: emailData.from,
            to: Array.isArray(emailData.to) ? emailData.to.join(', ') : emailData.to,
            subject: emailData.subject || '(no subject)',
            html: null, // Will fetch separately
            text: null,
            attachments: emailData.attachments,
            headers: emailData.headers,
            rawData: emailData,
          });
          await savePipelineEvent({
            eventName: 'email.received.persisted',
            emailId: emailData.email_id,
            receivedEmailId: saved?.id || null,
            metadata: {
              from: emailData.from || null,
              to: emailData.to || null,
              subject: emailData.subject || null,
            },
          });
          console.log('✅ Inbound email saved, id:', saved?.id);
          
          // Fetch full email content from Resend API (async, don't block response)
          if (emailData.email_id) {
            setTimeout(async () => {
              try {
                await savePipelineEvent({
                  eventName: 'email.content.fetch.started',
                  emailId: emailData.email_id,
                  receivedEmailId: saved?.id || null,
                });
                console.log(`🔄 Fetching email content for ${emailData.email_id}...`);
                const fullEmail = await getReceivedEmailWithRetry(emailData.email_id, domain);
                
                const updatedEmail = await updateReceivedEmail(emailData.email_id, {
                  html: fullEmail.html,
                  text: fullEmail.text,
                  headers: fullEmail.headers,
                });

                const refreshedEmail = updatedEmail ||
                  await getReceivedEmailByEmailId(emailData.email_id);
                await savePipelineEvent({
                  eventName: 'email.content.fetch.completed',
                  emailId: emailData.email_id,
                  receivedEmailId: refreshedEmail?.id || saved?.id || null,
                  metadata: { hasHtml: !!fullEmail.html, hasText: !!fullEmail.text },
                });
                if (refreshedEmail) {
                  const recipients = extractEmailAddresses([
                    refreshedEmail.to_email,
                    emailData.to,
                    emailData.headers?.to,
                    emailData.headers?.['x-original-to'],
                    emailData.headers?.['delivered-to']
                  ]);
                  const isVacancyEmail = recipients.includes('vacancy@eternalgy.me');
                  const isPrEmail = recipients.includes('pr@eternalgy.me');

                  if (isVacancyEmail) {
                    try {
                      const applicationResult = await processJobApplicationEmail(refreshedEmail);
                      console.log('🧾 Job application processing result:', {
                        emailId: emailData.email_id,
                        skipped: applicationResult?.skipped || false,
                        status: applicationResult?.status,
                      });
                    } catch (jobErr) {
                      await savePipelineEvent({
                        eventName: 'application.processing.failed.webhook',
                        level: 'error',
                        emailId: emailData.email_id,
                        receivedEmailId: refreshedEmail.id,
                        message: jobErr.message,
                        metadata: { code: jobErr.code || null, status: jobErr.status || null },
                      });
                      console.error('❌ Job application processing failed:', jobErr.message);
                    }
                  }

                  if (isPrEmail) {
                    try {
                      const prPayload = {
                        email_id: refreshedEmail.email_id || refreshedEmail.id,
                        from: refreshedEmail.from_email,
                        subject: refreshedEmail.subject,
                        to: recipients.filter(r => r.includes('pr@eternalgy.me')),
                      };

                      console.log('📢 Notifying PR service:', prPayload);
                    const prResponse = await fetch('https://ee-pr.up.railway.app/webhook/email-received', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(prPayload),
                      });

                      if (prResponse.ok) {
                        try {
                          const acknowledgement = await sendEmail({
                            from: 'pr@eternalgy.me',
                            to: refreshedEmail.from_email,
                            subject: `Re: ${refreshedEmail.subject || 'Your message'}`,
                            text: 'Message received. Sent to PR AI to process.',
                            html: '<p>Message received.</p><p>Sent to PR AI to process.</p>',
                          });
                          console.log('✅ PR acknowledgement sent:', acknowledgement);
                        } catch (replyErr) {
                          console.error('❌ PR acknowledgement error:', replyErr.message);
                        }
                        const prResult = await prResponse.json();
                        console.log('✅ PR service notified:', prResult);
                      } else {
                        console.error('❌ PR service notification failed:', prResponse.status, await prResponse.text());
                      }
                    } catch (prErr) {
                      console.error('❌ PR notification error:', prErr.message);
                    }
                  }

                  const taskResult = await enqueueSedaTaskForReceivedEmail(refreshedEmail);
                  if (taskResult.matched) {
                    console.log(`📌 SEDA approval task ${taskResult.created ? 'created' : 'already exists'}: ${taskResult.task?.id}`);
                  }
                }
                
                console.log('✅ Email content updated');
              } catch (err) {
                await savePipelineEvent({
                  eventName: 'email.content.fetch.failed',
                  level: 'error',
                  emailId: emailData.email_id,
                  receivedEmailId: saved?.id || null,
                  message: err.message,
                  metadata: { code: err.code || null, status: err.status || null },
                });
                console.error('❌ Failed to fetch email content:', err.message);
              }
            }, 100);
          }
        }
      }
      
      json(res, 200, { received: true });
    } catch (err) {
      console.error('❌ Webhook error:', err);
      json(res, 500, { error: err.message });
    }
  },

  // Get stats
  'GET /stats': async (req, res) => {
    try {
      const stats = isDatabaseAvailable() ? await getStats() : { note: 'Database not configured' };
      json(res, 200, { success: true, data: stats });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  // Get stats by domain
  'GET /stats/domains': async (req, res) => {
    try {
      const stats = isDatabaseAvailable() 
        ? await getStatsByDomain() 
        : { note: 'Database not configured' };
      json(res, 200, { success: true, data: stats });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  // Get all configured domains
  'GET /domains': async (req, res) => {
    try {
      const configuredDomains = config.EMAIL_DOMAINS || [];
      const sentDomains = isDatabaseAvailable() ? await getSentDomains() : [];
      const receivedDomains = isDatabaseAvailable() ? await getReceivedDomains() : [];
      
      // Merge all domains
      const allDomains = new Set([...configuredDomains, ...sentDomains, ...receivedDomains]);
      
      const domainData = Array.from(allDomains).map(domain => ({
        domain,
        configured: configuredDomains.includes(domain),
        defaultSender: config.DEFAULT_SENDERS[domain] || `noreply@${domain}`,
        isPrimary: domain === config.EMAIL_DOMAIN,
      }));
      
      json(res, 200, { success: true, data: domainData });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  // Get sent emails
  'GET /emails': async (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query?.limit) || 50, 100);
      const domain = req.query?.domain;
      const search = req.query?.q;
      const field = req.query?.field;
      
      let emails;
      if (isDatabaseAvailable()) {
        if (search && search.trim()) {
          emails = await searchEmails({ search, field, domain, limit });
        } else {
          emails = domain 
            ? await getRecentEmailsByDomain(domain, limit)
            : await getRecentEmails(limit);
        }
      } else {
        emails = [];
      }
      
      json(res, 200, { success: true, data: emails });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  // Get received (inbound) emails
  'GET /received-emails': async (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query?.limit) || 50, 100);
      const domain = req.query?.domain;
      const search = req.query?.q;
      const field = req.query?.field;
      
      let emails;
      if (isDatabaseAvailable()) {
        if (search && search.trim()) {
          emails = await searchReceivedEmails({ search, field, domain, limit });
        } else {
          emails = domain
            ? await getReceivedEmailsByDomain(domain, limit)
            : await getReceivedEmails(limit);
        }
      } else {
        emails = [];
      }
      
      json(res, 200, { success: true, data: emails });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  // View a single sent email by database ID or Resend ID
  'GET /emails/:id': async (req, res) => {
    try {
      if (!isDatabaseAvailable()) {
        return json(res, 503, { success: false, error: 'Database not available' });
      }

      const id = req.params.id;
      let email;

      // Try database ID first (numeric), then Resend ID (string)
      if (/^\d+$/.test(id)) {
        email = await getEmailById(parseInt(id));
      } else {
        email = await getEmailByResendId(id);
      }

      if (!email) {
        return json(res, 404, { success: false, error: 'Email not found' });
      }

      json(res, 200, { success: true, data: email });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  // View a single received email by database ID or email ID
  'GET /received-emails/:id': async (req, res) => {
    try {
      if (!isDatabaseAvailable()) {
        return json(res, 503, { success: false, error: 'Database not available' });
      }

      const id = req.params.id;
      let email;

      // Try database ID first (numeric), then email_id (string)
      if (/^\d+$/.test(id)) {
        email = await getReceivedEmailById(parseInt(id));
      } else {
        email = await getReceivedEmailByEmailId(id);
      }

      if (!email) {
        return json(res, 404, { success: false, error: 'Email not found' });
      }

      json(res, 200, { success: true, data: email });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  // Get email attachments
  'GET /received-emails/:id/attachments': async (req, res) => {
    try {
      if (!isDatabaseAvailable()) {
        return json(res, 503, { success: false, error: 'Database not available' });
      }

      const id = req.params.id;
      let email;

      // Try database ID first (numeric), then email_id (string)
      if (/^\d+$/.test(id)) {
        email = await getReceivedEmailById(parseInt(id));
      } else {
        email = await getReceivedEmailByEmailId(id);
      }

      if (!email) {
        return json(res, 404, { success: false, error: 'Email not found' });
      }

      if (!email.email_id) {
        return json(res, 400, { success: false, error: 'Email has no Resend ID' });
      }

      const attachments = await fetchAttachments(email.email_id, email.domain);
      
      json(res, 200, { 
        success: true, 
        data: attachments 
      });
    } catch (err) {
      console.error('❌ Failed to fetch attachments:', err);
      json(res, 500, { success: false, error: err.message });
    }
  },

  // Proxy download attachment (handles CORS and expired URLs)
  'GET /attachments/:emailId/:filename': async (req, res) => {
    try {
      const { emailId, filename } = req.params;
      
      if (!emailId || !filename) {
        return json(res, 400, { success: false, error: 'Missing emailId or filename' });
      }

      // Get domain from database if available
      let domain = null;
      if (isDatabaseAvailable()) {
        const email = await getReceivedEmailByEmailId(emailId);
        domain = email?.domain;
      }

      // Fetch fresh attachments to get valid download_url
      const attachments = await fetchAttachments(emailId, domain);
      const attachment = attachments.find(a => a.filename === decodeURIComponent(filename));
      
      if (!attachment) {
        return json(res, 404, { success: false, error: 'Attachment not found' });
      }

      // Download the attachment content
      const content = await downloadAttachment(attachment.download_url);
      
      // Set appropriate headers
      res.writeHead(200, {
        'Content-Type': attachment.content_type || 'application/octet-stream',
        'Content-Disposition': `inline; filename="${encodeURIComponent(attachment.filename)}"`,
        'Content-Length': content.length,
      });
      res.end(content);
    } catch (err) {
      console.error('❌ Failed to download attachment:', err);
      json(res, 500, { success: false, error: err.message });
    }
  },

  // Download attachment with download header
  'GET /attachments/:emailId/:filename/download': async (req, res) => {
    try {
      const { emailId, filename } = req.params;
      
      if (!emailId || !filename) {
        return json(res, 400, { success: false, error: 'Missing emailId or filename' });
      }

      // Get domain from database if available
      let domain = null;
      if (isDatabaseAvailable()) {
        const email = await getReceivedEmailByEmailId(emailId);
        domain = email?.domain;
      }

      // Fetch fresh attachments to get valid download_url
      const attachments = await fetchAttachments(emailId, domain);
      const attachment = attachments.find(a => a.filename === decodeURIComponent(filename));
      
      if (!attachment) {
        return json(res, 404, { success: false, error: 'Attachment not found' });
      }

      // Download the attachment content
      const content = await downloadAttachment(attachment.download_url);
      
      // Set appropriate headers for download
      res.writeHead(200, {
        'Content-Type': attachment.content_type || 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${encodeURIComponent(attachment.filename)}"`,
        'Content-Length': content.length,
      });
      res.end(content);
    } catch (err) {
      console.error('❌ Failed to download attachment:', err);
      json(res, 500, { success: false, error: err.message });
    }
  },

  // SEDA ATAP approval tasks (read-only dashboard endpoints are public like the email inbox)
  'GET /seda-tasks': async (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query?.limit) || 50, 100);
      const status = req.query?.status || null;
      const reviewParam = req.query?.requires_manual_review;
      const requiresManualReview = reviewParam === 'true'
        ? true
        : reviewParam === 'false'
          ? false
          : null;

      const tasks = await getSedaTasks({
        limit,
        status,
        requiresManualReview,
      });

      json(res, 200, { success: true, data: tasks });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  'GET /seda-tasks/stats': async (req, res) => {
    try {
      const stats = await getSedaTaskStats();
      json(res, 200, { success: true, data: stats });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  'GET /seda-tasks/:id': async (req, res) => {
    try {
      const task = await getSedaTaskById(parseInt(req.params.id));
      if (!task) {
        return json(res, 404, { success: false, error: 'SEDA task not found' });
      }

      json(res, 200, { success: true, data: task });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  'POST /seda-tasks/from-received-email/:id': async (req, res) => {
    try {
      const result = await enqueueSedaTaskForReceivedEmailId(req.params.id);
      if (!result.matched) {
        return json(res, 422, {
          success: false,
          error: result.classification?.reason || 'Email did not match SEDA ATAP approval rules',
          data: result,
        });
      }

      json(res, result.created ? 201 : 200, {
        success: true,
        data: result,
      });
    } catch (err) {
      json(res, err.status || 500, { success: false, error: err.message });
    }
  },

  'POST /seda-tasks/:id/retry': async (req, res) => {
    try {
      const task = await retrySedaTaskById(parseInt(req.params.id));
      json(res, 200, { success: true, data: task });
    } catch (err) {
      json(res, err.status || 500, { success: false, error: err.message });
    }
  },

  // Manually scan received emails since N days ago and create PENDING SEDA tasks for any matches
  'POST /seda-tasks/scan': async (req, res) => {
    try {
      const body = await parseBody(req);
      const sinceDays = body.days !== undefined ? Number(body.days) : 7;
      const domain = body.domain || null;
      const limit = body.limit ? Math.min(parseInt(body.limit) || 500, 1000) : 500;

      const result = await scanReceivedEmailsForSedaTasks({ sinceDays, domain, limit });
      json(res, 200, { success: true, data: result });
    } catch (err) {
      json(res, err.status || 500, { success: false, error: err.message });
    }
  },

  // Re-fetch email content from Resend API
  'POST /received-emails/fetch': async (req, res) => {
    try {
      if (!isDatabaseAvailable()) {
        return json(res, 503, { success: false, error: 'Database not available' });
      }

      const body = await parseBody(req);
      const emailId = body.email_id;
      
      if (!emailId) {
        return json(res, 400, { success: false, error: 'email_id required in body' });
      }

      // Get domain from database for API key selection
      const email = await getReceivedEmailByEmailId(emailId);
      const domain = email?.domain;

      console.log(`🔄 Manually fetching content for email: ${emailId}`);
      
      const fullEmail = await getReceivedEmailWithRetry(emailId, domain);
      
      const updated = await updateReceivedEmail(emailId, {
        html: fullEmail.html,
        text: fullEmail.text,
        headers: fullEmail.headers,
      });

      const refreshedEmail = updated || await getReceivedEmailByEmailId(emailId);
      const taskResult = refreshedEmail
        ? await enqueueSedaTaskForReceivedEmail(refreshedEmail)
        : { matched: false };
      let applicationResult = null;

      if (refreshedEmail) {
        const recipients = extractEmailAddresses([
          refreshedEmail.to_email,
          refreshedEmail.headers?.to,
          refreshedEmail.headers?.['x-original-to'],
          refreshedEmail.headers?.['delivered-to'],
        ]);
        if (recipients.includes('vacancy@eternalgy.me')) {
          applicationResult = await processJobApplicationEmail(refreshedEmail);
        }
      }

      json(res, 200, {
        success: true,
        message: 'Email content updated',
        data: {
          hasHtml: !!fullEmail.html,
          hasText: !!fullEmail.text,
          application: applicationResult,
          sedaTask: taskResult.matched
            ? { created: taskResult.created, task: taskResult.task }
            : null,
        }
      });
    } catch (err) {
      console.error('❌ Failed to fetch email content:', err);
      json(res, 500, { success: false, error: err.message });
    }
  },

  // ============================================
  // API Key Management (Admin UI)
  // ============================================
  
  // Get all API keys
  'GET /api-keys': async (req, res) => {
    try {
      if (!isDatabaseAvailable()) {
        return json(res, 503, { success: false, error: 'Database not available' });
      }

      const keys = await getAllApiKeys();
      json(res, 200, { success: true, data: keys });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  // Create or update API key
  'POST /api-keys': async (req, res) => {
    try {
      if (!isDatabaseAvailable()) {
        return json(res, 503, { success: false, error: 'Database not available' });
      }

      const body = await parseBody(req);
      
      if (!body.domain || !body.api_key) {
        return json(res, 400, {
          error: 'Missing required fields: domain, api_key',
        });
      }

      const result = await saveApiKey(body.domain, body.api_key, body.description || '');
      
      // Clear cache so new key is used immediately
      clearApiKeysCache();
      
      json(res, 200, { success: true, data: result });
    } catch (err) {
      console.error('Save API key error:', err);
      json(res, 500, { success: false, error: err.message });
    }
  },

  // Update API key (toggle active, update description)
  'PATCH /api-keys/:id': async (req, res) => {
    try {
      if (!isDatabaseAvailable()) {
        return json(res, 503, { success: false, error: 'Database not available' });
      }

      const id = parseInt(req.params.id);
      const body = await parseBody(req);
      
      const updates = {};
      if (body.api_key !== undefined) updates.api_key = body.api_key;
      if (body.description !== undefined) updates.description = body.description;
      if (body.is_active !== undefined) updates.is_active = body.is_active;

      const result = await updateApiKey(id, updates);
      
      if (!result) {
        return json(res, 404, { success: false, error: 'API key not found' });
      }
      
      // Clear cache so changes take effect immediately
      clearApiKeysCache();
      
      json(res, 200, { success: true, data: result });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  // Delete API key
  'DELETE /api-keys/:id': async (req, res) => {
    try {
      if (!isDatabaseAvailable()) {
        return json(res, 503, { success: false, error: 'Database not available' });
      }

      const id = parseInt(req.params.id);
      const deleted = await deleteApiKey(id);
      
      if (!deleted) {
        return json(res, 404, { success: false, error: 'API key not found' });
      }
      
      // Clear cache so deletion takes effect immediately
      clearApiKeysCache();
      
      json(res, 200, { success: true, message: 'API key deleted' });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  // ============================================
  // Agent Email Account Management (Admin UI)
  // ============================================
  
  // Get all agents
  'GET /agents': async (req, res) => {
    try {
      if (!isDatabaseAvailable()) {
        return json(res, 503, { success: false, error: 'Database not available' });
      }

      const agents = await getAgents();
      json(res, 200, { success: true, data: agents });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  // Get agent by bubble ID
  'GET /agents/:bubbleId': async (req, res) => {
    try {
      if (!isDatabaseAvailable()) {
        return json(res, 503, { success: false, error: 'Database not available' });
      }

      const agent = await getAgentByBubbleId(req.params.bubbleId);
      
      if (!agent) {
        return json(res, 404, { success: false, error: 'Agent not found' });
      }

      json(res, 200, { success: true, data: agent });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  // Get all agent email accounts
  'GET /agent-email-accounts': async (req, res) => {
    try {
      if (!isDatabaseAvailable()) {
        return json(res, 503, { success: false, error: 'Database not available' });
      }

      const urlObj = new URL(req.url, `http://${req.headers.host}`);
      const agentBubbleId = urlObj.searchParams.get('agent_bubble_id');

      let accounts;
      if (agentBubbleId) {
        accounts = await getAgentEmailAccountsByAgent(agentBubbleId);
      } else {
        accounts = await getAgentEmailAccounts();
      }

      json(res, 200, { success: true, data: accounts });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  // Create agent email account
  'POST /agent-email-accounts': async (req, res) => {
    try {
      if (!isDatabaseAvailable()) {
        return json(res, 503, { success: false, error: 'Database not available' });
      }

      const body = await parseBody(req);
      
      if (!body.agent_bubble_id || !body.email_prefix) {
        return json(res, 400, {
          error: 'Missing required fields: agent_bubble_id, email_prefix',
        });
      }

      const emailPrefix = body.email_prefix.trim().toLowerCase();
      const emailDomain = (body.email_domain || 'eternalgy.me').trim().toLowerCase();

      // Validate email prefix (lowercase alphanumeric + dash/underscore)
      const prefixRegex = /^[a-z0-9_-]+$/;
      if (!prefixRegex.test(emailPrefix)) {
        return json(res, 400, {
          error: 'Invalid email prefix. Use lowercase letters, numbers, dash, or underscore only.',
        });
      }

      const fullEmail = `${emailPrefix}@${emailDomain}`;

      // Prevent the same email from being assigned twice to the same agent.
      const exists = await agentEmailAssignmentExists(body.agent_bubble_id, fullEmail);
      if (exists) {
        return json(res, 409, {
          error: 'This email is already assigned to the selected agent',
        });
      }

      // Verify agent exists
      const agent = await getAgentByBubbleId(body.agent_bubble_id);
      if (!agent) {
        return json(res, 404, {
          error: 'Agent not found',
        });
      }

      const result = await createAgentEmailAccount(body.agent_bubble_id, emailPrefix, emailDomain);
      
      json(res, 201, { success: true, data: result });
    } catch (err) {
      console.error('Create agent email account error:', err);
      json(res, 500, { success: false, error: err.message });
    }
  },

  // Delete agent email account
  'DELETE /agent-email-accounts/:id': async (req, res) => {
    try {
      if (!isDatabaseAvailable()) {
        return json(res, 503, { success: false, error: 'Database not available' });
      }

      const id = parseInt(req.params.id);
      const deleted = await deleteAgentEmailAccount(id);
      
      if (!deleted) {
        return json(res, 404, { success: false, error: 'Email account not found' });
      }
      
      json(res, 200, { success: true, message: 'Email account deleted' });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  // ============================================
  // Recruitment Automation (Admin UI)
  // ============================================

  'GET /job-applications': async (req, res) => {
    try {
      if (!isDatabaseAvailable()) {
        return json(res, 503, { success: false, error: 'Database not available' });
      }

      const applications = await getJobApplications({
        limit: req.query?.limit,
        status: req.query?.status || null,
      });
      json(res, 200, { success: true, data: applications });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  'GET /hod-departments': async (req, res) => {
    try {
      if (!isDatabaseAvailable()) {
        return json(res, 503, { success: false, error: 'Database not available' });
      }
      json(res, 200, { success: true, data: await getHodDepartments() });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  'POST /hod-departments': async (req, res) => {
    try {
      if (!isDatabaseAvailable()) {
        return json(res, 503, { success: false, error: 'Database not available' });
      }

      const body = await parseBody(req);
      if (!body.department || !body.hod_whatsapp_number) {
        return json(res, 400, {
          success: false,
          error: 'Missing required fields: department, hod_whatsapp_number',
        });
      }

      const result = await saveHodDepartment(
        body.department,
        body.hod_whatsapp_number,
        body.is_active !== false
      );
      json(res, 200, { success: true, data: result });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  'DELETE /hod-departments/:id': async (req, res) => {
    try {
      if (!isDatabaseAvailable()) {
        return json(res, 503, { success: false, error: 'Database not available' });
      }

      const deleted = await deleteHodDepartment(Number(req.params.id));
      if (!deleted) {
        return json(res, 404, { success: false, error: 'HOD department not found' });
      }
      json(res, 200, { success: true });
    } catch (err) {
      json(res, 500, { success: false, error: err.message });
    }
  },

  // Mailbox accounts (admin) and the per-account inbox API
  ...mailboxRoutes,

  // Sign-in page for a single mailbox
  'GET /inbox': async (req, res) => {
    serveStatic(res, path.join(process.cwd(), 'public', 'inbox.html'));
  },

  // API docs
  'GET /api': async (req, res) => {
    json(res, 200, {
      name: 'EE-Mail Service',
      version: '1.0.0',
      domain: config.EMAIL_DOMAIN,
      database: isDatabaseAvailable() ? 'connected' : 'not configured',
      documentation: {
        send_email: {
          endpoint: 'POST /send',
          description: 'Send a single email with optional attachments',
          request_body: {
            to: 'string or array - Recipient email(s)',
            subject: 'string - Email subject',
            html: 'string - HTML content (optional if text provided)',
            text: 'string - Plain text content (optional if html provided)',
            from: 'string - Sender email (optional, uses domain default)',
            domain: 'string - Domain to use (optional, auto-detected from from)',
            cc: 'array - CC recipients (optional)',
            bcc: 'array - BCC recipients (optional)',
            attachments: [
              {
                filename: 'string - File name',
                content: 'string - Base64 encoded file content'
              }
            ]
          },
          limits: {
            max_attachment_size: '10MB per file',
            max_total_attachments: '10MB total',
          },
          example: {
            to: 'user@example.com',
            subject: 'Hello',
            html: '<h1>Hello World</h1>',
            attachments: [
              { filename: 'doc.pdf', content: 'base64content...' }
            ]
          }
        },
        send_batch: {
          endpoint: 'POST /send-batch',
          description: 'Send multiple emails in one request',
          request_body: {
            emails: 'array of email objects (same as /send)'
          }
        },
        list_sent: {
          endpoint: 'GET /emails?domain=&limit=50&q=&field=all',
          description: 'List sent emails with optional domain filter and search'
        },
        list_received: {
          endpoint: 'GET /received-emails?domain=&limit=50&q=&field=all',
          description: 'List received (inbound) emails with optional domain filter and search'
        },
        api_keys: {
          description: 'Manage Resend API keys per domain (stored in database)',
          endpoints: [
            { method: 'GET', path: '/api-keys', description: 'List all API keys (key value hidden)' },
            { 
              method: 'POST', 
              path: '/api-keys', 
              description: 'Create or update API key for a domain',
              body: { domain: 'domain.com', api_key: 're_xxxx', description: 'optional' }
            },
            { 
              method: 'PATCH', 
              path: '/api-keys/:id', 
              description: 'Update API key (toggle active, change description)',
              body: { api_key: 'new_key', description: 'new desc', is_active: true }
            },
            { method: 'DELETE', path: '/api-keys/:id', description: 'Delete API key' }
          ]
        }
      },
      endpoints: [
        { method: 'GET', path: '/seda-tasks', description: 'List protected SEDA ATAP approval tasks' },
        { method: 'GET', path: '/seda-tasks/stats', description: 'Get protected SEDA task counts' },
        { method: 'GET', path: '/seda-tasks/:id', description: 'Get one protected SEDA task' },
        { method: 'POST', path: '/seda-tasks/from-received-email/:id', description: 'Create a protected PENDING task from an existing received email' },
        { method: 'POST', path: '/seda-tasks/:id/retry', description: 'Make a protected SEDA task retryable' },
        { method: 'POST', path: '/seda-tasks/scan', description: 'Scan received emails since N days ago and create PENDING tasks for any matches (public, body: { days, domain, limit })' },
        { method: 'GET', path: '/health', description: 'Application liveness check' },
        { method: 'GET', path: '/health/ai', description: 'AI provider readiness and live smoke test' },
        { method: 'GET', path: '/pipeline-events?email_id=&received_email_id=&limit=', description: 'Inspect structured recruitment pipeline events' },
        { method: 'GET', path: '/stats', description: 'Email statistics (sent)' },
        { method: 'GET', path: '/emails', description: 'List sent emails with optional domain and search filters' },
        { method: 'GET', path: '/emails/:id', description: 'View a single sent email by ID (database ID or Resend ID)' },
        { method: 'GET', path: '/received-emails', description: 'List received (inbound) emails with optional domain and search filters' },
        { method: 'GET', path: '/received-emails/:id', description: 'View a single received email by ID (database ID or email ID)' },
        { method: 'POST', path: '/send', description: 'Send email with optional attachments (10MB limit)' },
        { method: 'POST', path: '/send-batch', description: 'Send batch emails' },
        { method: 'POST', path: '/webhook', description: 'Receive webhooks & inbound emails' },
        { method: 'POST', path: '/received-emails/fetch', description: 'Re-fetch email content and retry vacancy processing from Resend' },
        { method: 'GET', path: '/domains', description: 'List all known domains (configured + seen in emails)' },
        { method: 'GET', path: '/stats/domains', description: 'Get stats grouped by domain' },
        { method: 'GET', path: '/received-emails/:id/attachments', description: 'Get email attachments list' },
        { method: 'GET', path: '/attachments/:emailId/:filename', description: 'View attachment inline' },
        { method: 'GET', path: '/attachments/:emailId/:filename/download', description: 'Download attachment' },
        { method: 'GET', path: '/api-keys', description: 'List all API keys (admin)' },
        { method: 'POST', path: '/api-keys', description: 'Create/update API key (admin)' },
        { method: 'PATCH', path: '/api-keys/:id', description: 'Update API key (admin)' },
        { method: 'DELETE', path: '/api-keys/:id', description: 'Delete API key (admin)' },
        { method: 'GET', path: '/agents', description: 'List all agents' },
        { method: 'GET', path: '/agents/:bubbleId', description: 'Get agent by Bubble.io ID' },
        { method: 'GET', path: '/agent-email-accounts', description: 'List agent-to-email assignments' },
        { method: 'POST', path: '/agent-email-accounts', description: 'Create agent email assignment' },
        { method: 'DELETE', path: '/agent-email-accounts/:id', description: 'Delete agent email assignment' },
        { method: 'GET', path: '/mailbox-accounts', description: 'List mailbox accounts (admin)' },
        { method: 'POST', path: '/mailbox-accounts', description: 'Create a mailbox account with a password (admin)' },
        { method: 'PATCH', path: '/mailbox-accounts/:id', description: 'Reset a mailbox password or enable/disable the account (admin)' },
        { method: 'DELETE', path: '/mailbox-accounts/:id', description: 'Delete a mailbox account (admin)' },
        { method: 'GET', path: '/inbox', description: 'Sign-in page showing the inbox of one mailbox account' },
        { method: 'POST', path: '/inbox/messages/:id/reply', description: 'Reply to an email from the signed-in mailbox (body: { text })' },
        { method: 'GET', path: '/job-applications', description: 'List classified recruitment applications' },
        { method: 'GET', path: '/hod-departments', description: 'List department HOD WhatsApp mappings' },
        { method: 'POST', path: '/hod-departments', description: 'Create or update a department HOD mapping' },
        { method: 'DELETE', path: '/hod-departments/:id', description: 'Delete a department HOD mapping' },
      ],
    });
  },
};

// Create server
export function createServer() {
  validateConfig();

  return http.createServer(async (req, res) => {
    setCors(res);

    // Handle preflight
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url, `http://${req.headers.host}`);
    const pathname = url.pathname;
    const routeKey = `${req.method} ${pathname}`;

    // Attach query params to request
    req.query = Object.fromEntries(url.searchParams.entries());

    // API routes - exact match first
    const handler = routes[routeKey];
    if (handler) {
      await handler(req, res);
      return;
    }

    // Try to match dynamic routes (e.g., /emails/:id)
    const routeParts = pathname.split('/').filter(Boolean);
    for (const [routePattern, routeHandler] of Object.entries(routes)) {
      const [method, pattern] = routePattern.split(' ');
      if (method !== req.method) continue;

      const patternParts = pattern.split('/').filter(Boolean);
      if (patternParts.length !== routeParts.length) continue;

      const params = {};
      let isMatch = true;

      for (let i = 0; i < patternParts.length; i++) {
        if (patternParts[i].startsWith(':')) {
          // Extract parameter name (remove ':')
          const paramName = patternParts[i].slice(1);
          params[paramName] = routeParts[i];
        } else if (patternParts[i] !== routeParts[i]) {
          isMatch = false;
          break;
        }
      }

      if (isMatch) {
        req.params = params;
        await routeHandler(req, res);
        return;
      }
    }

    // Serve admin page at root
    if (pathname === '/') {
      serveStatic(res, path.join(process.cwd(), 'public', 'index.html'));
      return;
    }

    // Serve static files from public directory
    if (pathname.startsWith('/')) {
      const filePath = path.join(process.cwd(), 'public', pathname);
      // Security: ensure file is within public directory
      const resolvedPath = path.resolve(filePath);
      const publicDir = path.resolve(process.cwd(), 'public');
      
      if (resolvedPath.startsWith(publicDir) && fs.existsSync(resolvedPath)) {
        serveStatic(res, resolvedPath);
        return;
      }
    }

    json(res, 404, { error: 'Not found' });
  });
}
