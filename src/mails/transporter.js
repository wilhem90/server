import nodemailer from "nodemailer";

// Create a transporter using SMTP
const transporter = nodemailer.createTransport({
  host: "smtp.hostinger.com",
  port: 465,
  secure: true, // use SSL/TLS directly since port 465 is for SMTPS
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

// Check the connection configuration
transporter.verify((error, _success) => {
  if (error) {
    console.log(error);
  }
});
export default transporter;
