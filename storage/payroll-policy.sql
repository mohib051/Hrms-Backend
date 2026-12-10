-- Keep ordinary Storage clients away from the payroll bucket even if another
-- permissive storage.objects policy applies to every bucket.
DROP POLICY IF EXISTS "Block direct payroll storage access" ON storage.objects;
CREATE POLICY "Block direct payroll storage access"
ON storage.objects AS RESTRICTIVE FOR ALL TO anon, authenticated
USING (bucket_id <> 'hrms-payslips')
WITH CHECK (bucket_id <> 'hrms-payslips');
