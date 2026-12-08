The playbook is still on its defaults. A company admin hasn't configured it yet. There's no skill named "company-playbook" in this chat, so I used `get_company_playbook`. Below are the stored values as returned (org `6836f7ab-84ec-4b0e-99af-9791df56de00`, version 1).

**Playbook content**
- **Sales targets:** "Not configured yet — ask a company admin to run update_company_playbook." No targets are stored.
- **Product terms:** "Standard Stockroom product terms apply." This is a generic default, with no warranty or shipping specifics.
- **Sign-off steps:** "Standard manager review before finalizing monthly close." This is also a default, and it says nothing about quote or discount approvals.

**Company settings (stored)**
- Currency: EUR
- Fiscal year start: month 4 (April)
- Sales threshold: 25,000

**Metadata:** `configured: false`, and `updated_at` is the epoch placeholder (1970-01-01), which means the playbook has never been edited.

Your discount-policy document is separate from the playbook. It does contain real approval rules, such as manager approval for discounts above 15%, which I listed earlier. If you're an admin, I can update the playbook with real targets, terms and sign-off steps (300 characters per field). Send me the text and I'll write it.